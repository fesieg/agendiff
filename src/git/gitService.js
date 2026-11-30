// Thin wrapper over the `git` CLI. All diffing is delegated to git so the
// output matches real PR semantics (rename detection, binary detection, etc.).
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

// Run git in a repo. `okCodes` lists non-zero exit codes to treat as success
// (git diff --no-index returns 1 when files differ, which is not an error).
function git(repoRoot, args, { okCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      // core.quotePath=false keeps non-ASCII paths literal instead of octal-escaped.
      ['-c', 'core.quotePath=false', '-C', repoRoot, ...args],
      { maxBuffer: 256 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && !okCodes.includes(err.code)) {
          reject(new Error(`git ${args.join(' ')} failed: ${stderr || err.message}`));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

// Pick a sensible base ref: prefer main, then master, then origin's default.
export async function getDefaultBase(repoRoot) {
  const candidates = ['main', 'master'];
  for (const ref of candidates) {
    try {
      await git(repoRoot, ['rev-parse', '--verify', '--quiet', ref]);
      return ref;
    } catch {
      /* not present */
    }
  }
  try {
    const out = await git(repoRoot, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    const ref = out.trim();
    if (ref) return ref; // e.g. "origin/main"
  } catch {
    /* no origin HEAD */
  }
  return 'HEAD'; // last resort: diff against working tree only
}

// Current branch name, or a short SHA when detached.
export async function getHead(repoRoot) {
  const name = (await git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  if (name && name !== 'HEAD') return name;
  const sha = (await git(repoRoot, ['rev-parse', '--short', 'HEAD'])).trim();
  return sha || 'HEAD';
}

async function mergeBase(repoRoot, base) {
  try {
    return (await git(repoRoot, ['merge-base', base, 'HEAD'])).trim();
  } catch {
    return base; // base may not share history (e.g. HEAD sentinel) — diff directly
  }
}

const DIFF_FLAGS = ['--no-color', '--find-renames', '--find-copies'];

async function untrackedPatches(repoRoot) {
  const listing = await git(repoRoot, ['ls-files', '--others', '--exclude-standard']);
  const files = listing.split('\n').map((s) => s.trim()).filter(Boolean);
  const patches = [];
  for (const file of files) {
    // --no-index synthesizes an "added file" patch; exit code 1 == differs.
    const patch = await git(
      repoRoot,
      ['diff', ...DIFF_FLAGS, '--no-index', '--', '/dev/null', file],
      { okCodes: [0, 1] }
    );
    if (patch) patches.push(patch);
  }
  return patches.join('');
}

/**
 * Produce the raw combined patch text for the requested mode.
 *  - branch:  committed changes on this branch vs base (closest to a real PR)
 *  - working: uncommitted changes (staged + unstaged) + untracked
 *  - all:     branch commits + working tree + untracked (default; superset)
 */
// Refs arrive from the query string (?base=) and are used in git's option
// position, so anything git could read as a flag must be rejected before it
// reaches argv (e.g. --output=<file> is a valid `git diff` option).
function assertSafeRef(ref) {
  if (typeof ref !== 'string' || !ref.trim() || ref.startsWith('-')) {
    throw new Error(`invalid base ref: ${JSON.stringify(ref)}`);
  }
  return ref;
}

export async function getDiff(repoRoot, { base, mode = 'all' } = {}) {
  const head = await getHead(repoRoot);
  const baseRef = assertSafeRef(base || (await getDefaultBase(repoRoot)));

  let patch = '';
  if (mode === 'working') {
    patch = await git(repoRoot, ['diff', ...DIFF_FLAGS, 'HEAD']);
    patch += await untrackedPatches(repoRoot);
  } else if (mode === 'branch') {
    const mb = await mergeBase(repoRoot, baseRef);
    patch = await git(repoRoot, ['diff', ...DIFF_FLAGS, mb, 'HEAD']);
  } else {
    // 'all' — committed changes plus untracked files.
    const mb = await mergeBase(repoRoot, baseRef);
    patch = await git(repoRoot, ['diff', ...DIFF_FLAGS, mb]);
    patch += await untrackedPatches(repoRoot);
  }

  return { patch, head, base: baseRef, mode };
}

// A cheap signal for "the diff would render differently now". Combines the
// commit sha (catches commits and checkouts) with the porcelain status and the
// size+mtime of every changed file (catches edits to an already-dirty file,
// which the status output alone would not show). Deliberately not a diff:
// this runs on a timer, and `git diff` on a large repo is not free.
export async function repoFingerprint(repoRoot) {
  const [sha, status] = await Promise.all([
    git(repoRoot, ['rev-parse', 'HEAD']).catch(() => ''),
    git(repoRoot, ['status', '--porcelain', '--untracked-files=all']).catch(() => ''),
  ]);
  const paths = status
    .split('\n')
    .filter(Boolean)
    // porcelain v1: 2 status chars, a space, then the path (or "old -> new")
    .map((line) => line.slice(3).split(' -> ').pop().trim())
    .filter(Boolean);
  const stats = await Promise.all(
    paths.map(async (rel) => {
      try {
        const st = await fs.stat(path.join(repoRoot, rel));
        return `${rel}:${st.size}:${st.mtimeMs}`;
      } catch {
        return `${rel}:gone`; // deleted between status and stat
      }
    })
  );
  return `${sha.trim()}|${status}|${stats.join(',')}`;
}

// Fetch a contiguous range of lines from a file for hunk-context expansion.
// rev === 'WORKTREE' reads the on-disk file (matches what's shown for
// all/working modes, including uncommitted edits); otherwise `git show rev:path`.
// start/end are 1-based inclusive. `eof` is true when `end` reached past the
// last line, so the caller can stop offering further downward expansion.
export async function getBlobLines(repoRoot, { rev, path: filePath, start, end }) {
  let content;
  if (rev === 'WORKTREE') {
    const abs = path.join(repoRoot, filePath);
    // Lexical containment is not enough — a symlink inside the worktree passes
    // it, and readFile would then follow it out of the repo.
    const [rootReal, fileReal] = await Promise.all([
      fs.realpath(repoRoot).catch(() => null),
      fs.realpath(abs).catch(() => null),
    ]);
    if (!rootReal || !fileReal || !(fileReal === rootReal || fileReal.startsWith(rootReal + path.sep))) {
      return { lines: [], eof: true };
    }
    content = await fs.readFile(fileReal, 'utf8').catch(() => '');
  } else {
    content = await git(repoRoot, ['show', `${rev}:${filePath}`]).catch(() => '');
  }
  const all = content.split('\n');
  if (all.length && all[all.length - 1] === '') all.pop(); // drop trailing newline artifact
  const from = Math.max(1, start);
  const lines = all.slice(from - 1, end);
  return { lines, from, eof: end >= all.length };
}
