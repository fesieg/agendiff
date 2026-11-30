import fs from 'node:fs';
import path from 'node:path';

const CONTEXT_LINES = 12;

function inferLanguage(filePath) {
  const ext = path.extname(filePath).replace('.', '');
  const map = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript',
    py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java',
    c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp',
    cs: 'csharp', php: 'php', swift: 'swift', kt: 'kotlin',
    sh: 'bash', bash: 'bash', zsh: 'bash',
    json: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml',
    md: 'markdown', html: 'html', css: 'css', scss: 'scss', sql: 'sql',
  };
  return map[ext] ?? '';
}

// Quote the current file content around the commented range so a fresh pi
// session can locate the code without any prior context.
function codeSnapshot(repoRoot, comment) {
  const filePath = comment.filePath ?? comment.file;
  if (!filePath || comment.startLine == null) return null;
  const abs = path.join(repoRoot, filePath);
  // guard against path traversal escaping the repo (filePath is user-supplied)
  if (!abs.startsWith(path.resolve(repoRoot) + path.sep)) return null;
  let lines;
  try {
    lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
  } catch {
    return null;
  }
  const start = Math.max(0, comment.startLine - CONTEXT_LINES);
  const end = Math.min(lines.length, comment.endLine + CONTEXT_LINES);
  const quoted = [];
  for (let i = start; i < end; i++) {
    const marker = i + 1 >= comment.startLine && i + 1 <= comment.endLine ? '>' : ' ';
    quoted.push(`${marker} ${String(i + 1).padStart(4)} | ${lines[i]}`);
  }
  return { filePath, start, end, lang: inferLanguage(filePath), text: quoted.join('\n') };
}

function snapshotBlock(snapshot) {
  if (!snapshot) return '(the file could not be read; locate it in the repository)';
  return `File: \`${snapshot.filePath}\` (lines ${snapshot.start + 1}-${snapshot.end}, '>' marks the commented lines)\n\`\`\`${snapshot.lang}\n${snapshot.text}\n\`\`\``;
}

export function buildProposePrompt(repoRoot, branch, comments) {
  const sections = comments
    .map((c) => {
      const snapshot = codeSnapshot(repoRoot, c);
      return [
        `### Comment ${c.id} — ${c.filePath ?? c.file} lines ${c.startLine}-${c.endLine}`,
        snapshotBlock(snapshot),
        `Your review comment:`,
        c.body,
      ].join('\n\n');
    })
    .join('\n\n---\n\n');

  return `You are responding to code review comments made in the pidiff review UI on the repository at ${repoRoot} (branch: ${branch ?? 'unknown'}).

For EACH comment below:
1. Locate and read the relevant code in the repository. The quoted snapshot is a starting point; read surrounding files if needed.
2. Reply with your reasoning and a concrete proposed fix as markdown. Include precise changes in fenced code blocks (file path + what to change).
3. DO NOT modify any files in this turn. Proposals only — the reviewer will approve or reject each one separately.

Wrap EACH reply in these exact markers so the review UI can attach it to the right thread:

<!-- pidiff:reply <commentId> -->
...your markdown reply for that comment...
<!-- /pidiff:reply -->

Every comment must get exactly one reply block. Review comments:

${sections}`;
}

export function buildApplyPrompt(repoRoot, branch, approved) {
  const sections = approved
    .map(({ comment, proposal }) => {
      const snapshot = codeSnapshot(repoRoot, comment);
      return [
        `### Comment ${comment.id} — ${comment.filePath ?? comment.file} lines ${comment.startLine}-${comment.endLine}`,
        snapshotBlock(snapshot),
        `The review comment:`,
        comment.body,
        `The fix you proposed earlier:`,
        proposal,
      ].join('\n\n');
    })
    .join('\n\n---\n\n');

  return `You are in the pidiff review UI on the repository at ${repoRoot} (branch: ${branch ?? 'unknown'}). You previously proposed fixes for the review comments below, and the reviewer has approved them.

For EACH approved comment below: apply the proposed fix to the repository now, editing the files directly. Stay faithful to the proposal; adjust only if the code has changed since it was written.

When all fixes are applied (or a fix turned out to be impossible), output ONE summary block:

<!-- pidiff:summary -->
- Comment <id>: what you changed (one line each)
<!-- /pidiff:summary -->

Approved comments:

${sections}`;
}

const tagRegex = (tag) =>
  // The id is optional: summary blocks carry none, reply blocks must (and are
  // matched against pending comment ids by the caller).
  new RegExp(`<!--\\s*pidiff:${tag}(?:\\s+([A-Za-z0-9_-]+))?\\s*-->([\\s\\S]*?)<!--\\s*/pidiff:${tag}\\s*-->`, 'g');

export function parseTaggedReplies(text, tag) {
  const out = [];
  const re = tagRegex(tag);
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push({ id: m[1], body: m[2].trim() });
  }
  return out;
}
