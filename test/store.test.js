// Unit tests for the SQLite comment store. Uses throwaway repo roots under
// the OS temp dir; each root maps to its own ~/.pidiff/<hash>/review.db.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  listComments,
  addComment,
  getComment,
  updateComment,
  deleteComment,
  clearComments,
  restoreCleared,
} from '../src/comments/commentStore.js';

let repoRoot;

beforeEach(() => {
  repoRoot = mkdtempSync(join(tmpdir(), 'pidiff-store-'));
});

test('addComment assigns id, timestamps, and defaults', () => {
  const c = addComment(repoRoot, { body: 'hello', branch: 'main' });
  assert.match(c.id, /^[0-9a-f]{8}$/);
  assert.equal(c.author, 'user');
  assert.equal(c.status, 'open');
  assert.equal(c.approved, false);
  assert.equal(c.parentId, null);
  assert.ok(Date.parse(c.timestamp));
  assert.equal(Date.parse(c.updatedAt), Date.parse(c.timestamp));
});

test('listComments returns added comments for the repo only', () => {
  addComment(repoRoot, { body: 'a', branch: 'main' });
  addComment(repoRoot, { body: 'b', branch: 'main' });
  addComment('/some/other/repo', { body: 'elsewhere', branch: 'main' });
  const all = listComments(repoRoot);
  assert.equal(all.length, 2);
  assert.deepEqual(all.map((c) => c.body).sort(), ['a', 'b']);
});

test('listComments filters by branch when given', () => {
  addComment(repoRoot, { body: 'main thread', branch: 'main' });
  addComment(repoRoot, { body: 'dev thread', branch: 'dev' });
  const main = listComments(repoRoot, 'main');
  assert.equal(main.length, 1);
  assert.equal(main[0].body, 'main thread');
});

test('getComment returns null for unknown id', () => {
  assert.equal(getComment(repoRoot, 'deadbeef'), null);
});

test('updateComment patches status, body, and approved', () => {
  const c = addComment(repoRoot, { body: 'x', branch: 'main' });
  const updated = updateComment(repoRoot, c.id, {
    status: 'resolved',
    approved: true,
  });
  assert.equal(updated.status, 'resolved');
  assert.equal(updated.approved, true);
  assert.ok(Date.parse(updated.updatedAt) >= Date.parse(updated.timestamp));
});

test('updateComment rejects unknown fields silently and keeps data valid', () => {
  const c = addComment(repoRoot, { body: 'x', branch: 'main' });
  const updated = updateComment(repoRoot, c.id, { bogus: 'nope' });
  assert.equal(updated.body, 'x');
});

test('deleteComment removes only the target', () => {
  const a = addComment(repoRoot, { body: 'a', branch: 'main' });
  const b = addComment(repoRoot, { body: 'b', branch: 'main' });
  assert.equal(deleteComment(repoRoot, a.id), true);
  assert.equal(deleteComment(repoRoot, a.id), false); // already gone
  assert.deepEqual(listComments(repoRoot).map((c) => c.id), [b.id]);
});

test('deleting a root cascades to its replies (no orphans)', () => {
  const root = addComment(repoRoot, { body: 'root', branch: 'main' });
  addComment(repoRoot, { body: 'reply', author: 'pi', parentId: root.id, branch: 'main' });
  deleteComment(repoRoot, root.id);
  assert.equal(listComments(repoRoot).length, 0);
});

test('replies survive clear and restore (durable undo)', () => {
  const root = addComment(repoRoot, { body: 'root', branch: 'main' });
  addComment(repoRoot, {
    body: 'reply',
    author: 'pi',
    parentId: root.id,
    branch: 'main',
  });
  const { cleared } = clearComments(repoRoot, 'main');
  assert.equal(cleared, 2);
  assert.equal(listComments(repoRoot).length, 0);

  const { restored } = restoreCleared(repoRoot);
  assert.equal(restored, 2);
  const after = listComments(repoRoot);
  assert.equal(after.length, 2);
  const reply = after.find((c) => c.parentId);
  assert.ok(reply, 'reply restored with its parentId');
  assert.equal(reply.author, 'pi');
});

test('restore with nothing cleared is a no-op', () => {
  assert.deepEqual(restoreCleared(repoRoot), { restored: 0 });
});

test('second clear clears the restored set again (stack is per-clear)', () => {
  addComment(repoRoot, { body: 'x', branch: 'main' });
  clearComments(repoRoot, 'main');
  restoreCleared(repoRoot);
  const { cleared } = clearComments(repoRoot, 'main');
  assert.equal(cleared, 1);
});

test('listComments honours an explicit limit (DoS guard)', () => {
  for (let i = 0; i < 5; i++) addComment(repoRoot, { body: `c${i}`, branch: 'main' });
  assert.equal(listComments(repoRoot, 'main', { limit: 3 }).length, 3);
});

test('cleared backup keeps only the newest rows', () => {
  const keepBackup = 4;
  for (let round = 0; round < 4; round++) {
    for (let i = 0; i < 3; i++) addComment(repoRoot, { body: `r${round}-${i}`, branch: 'main' });
    clearComments(repoRoot, 'main', { keepBackup });
  }
  const { restored } = restoreCleared(repoRoot);
  assert.equal(restored, keepBackup);
});
