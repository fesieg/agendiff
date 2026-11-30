import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDiff, getBlobLines } from '../src/git/gitService.js';

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pidiff-git-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'a\n');
  git('add', 'f.txt');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'one');
  return { dir, git };
}

// Regression: ?base= is attacker-supplied and used to sit in git's option
// position, so `--output=<file>` turned any page into an arbitrary file write.
test('getDiff refuses a base ref that looks like a git option', async () => {
  const { dir } = makeRepo();
  const target = path.join(dir, 'pwned.txt');
  await assert.rejects(() => getDiff(dir, { base: `--output=${target}`, mode: 'all' }), /base/);
  assert.equal(fs.existsSync(target), false, 'must not write the requested file');
});

test('getDiff still accepts real ref syntax', async () => {
  const { dir, git } = makeRepo();
  fs.writeFileSync(path.join(dir, 'f.txt'), 'a\nb\n');
  git('add', 'f.txt');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'two');
  const { patch, base } = await getDiff(dir, { base: 'HEAD~1', mode: 'branch' });
  assert.equal(base, 'HEAD~1');
  assert.match(patch, /\+b/);

  // Over-blocking guard: a plain ref name must still resolve (main == HEAD here,
  // so the diff itself is empty).
  const onHead = await getDiff(dir, { base: 'main', mode: 'branch' });
  assert.equal(onHead.base, 'main');
  assert.equal(onHead.patch, '');
});

// Regression: a symlink inside the worktree passed the lexical prefix check,
// so the read followed it out of the repo.
test('getBlobLines does not follow a symlink out of the repo', async () => {
  const { dir } = makeRepo();
  const secret = path.join(os.tmpdir(), `pidiff-secret-${path.basename(dir)}.txt`);
  fs.writeFileSync(secret, 'TOPSECRET\n');
  fs.symlinkSync(secret, path.join(dir, 'link'));
  try {
    const out = await getBlobLines(dir, { rev: 'WORKTREE', path: 'link', start: 1, end: 5 });
    assert.deepEqual(out.lines, []);
  } finally {
    fs.rmSync(secret, { force: true });
  }
});

test('getBlobLines still reads a real file in the repo', async () => {
  const { dir } = makeRepo();
  const out = await getBlobLines(dir, { rev: 'WORKTREE', path: 'f.txt', start: 1, end: 5 });
  assert.deepEqual(out.lines, ['a']);
});
