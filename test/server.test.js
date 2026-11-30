// Integration tests for the pidiff HTTP API. Spins up createServer against a
// throwaway git repo on port 0 and talks real HTTP to it. The pi runner is
// injected as a stub so no test touches a real provider; each branch gets its
// own comment space.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { addComment, listComments } from '../src/comments/commentStore.js';
import { createServer } from '../src/server.js';

let repoRoot;
let server;
let base;

// Stub the pi runner per test: by default instant no-op; tests that need
// marker-tagged output override it.
let runPiImpl = async () => 'OK';
const fakeRunPi = (...args) => runPiImpl(...args);

before(async () => {
  repoRoot = mkdtempSync(join(tmpdir(), 'pidiff-server-'));
  git('init', '-q');
  git('config', 'user.email', 'test@test');
  git('config', 'user.name', 'test');
  writeFileSync(join(repoRoot, 'app.js'), 'const a = 1;\nconst b = 2;\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  writeFileSync(join(repoRoot, 'app.js'), 'const a = 1;\nconst bb = 22;\n');

  const app = createServer({ repoRoot, runPi: fakeRunPi });
  await new Promise((resolve) => {
    server = app.listen(0).once('listening', resolve);
  });
  base = `http://localhost:${server.address().port}`;
});

after(() => {
  server?.close();
  rmSync(repoRoot, { recursive: true, force: true });
});

function git(...args) {
  execFileSync('git', args, { cwd: repoRoot });
}

async function post(path, body) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, data: await res.json() };
}

test('GET / renders the diff page', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /diff/);
});

test('healthz reports app and busy flag', async () => {
  const res = await fetch(base + '/healthz');
  const data = await res.json();
  assert.equal(data.app, 'pidiff');
  assert.equal(data.busy, false);
  assert.equal(data.repoRoot, repoRoot);
});

// Raw request so tests can forge a Host header (fetch forbids setting it).
function rawRequest(pathname, { method = 'GET', hostHeader } = {}) {
  const port = server.address().port;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: hostHeader ? { host: hostHeader } : {},
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('rejects a non-loopback Host header (DNS rebinding)', async () => {
  const evil = await rawRequest('/healthz', { hostHeader: 'evil.example.com' });
  assert.equal(evil.status, 403);

  const loopback = await rawRequest('/healthz', {
    hostHeader: `127.0.0.1:${server.address().port}`,
  });
  assert.equal(loopback.status, 200);
});

test('rejects a cross-origin Origin header on writes', async () => {
  const port = server.address().port;
  const res = await fetch(base + '/api/comments/clear', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example.com' },
    body: JSON.stringify({ branch: 'test-origin' }),
  });
  assert.equal(res.status, 403);

  const ok = await fetch(`http://127.0.0.1:${port}/api/comments/clear`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ branch: 'test-origin' }),
  });
  assert.equal(ok.status, 200);
});

test('comment markdown is sanitized before it reaches the client', async () => {
  const { status, data } = await post('/api/comments', {
    filePath: 'app.js',
    side: 'new',
    startLine: 2,
    endLine: 2,
    body: '<img src=x onerror="alert(1)"> **bold** <script>alert(2)</script>',
    branch: 'test-xss',
  });
  assert.equal(status, 200);
  const html = data.comment.bodyHtml;
  assert.doesNotMatch(html, /onerror/i);
  assert.doesNotMatch(html, /<script/i);
  assert.match(html, /<strong>bold<\/strong>/);
});

test('comment create and list roundtrip', async () => {
  const { status, data } = await post('/api/comments', {
    filePath: 'app.js',
    side: 'new',
    startLine: 2,
    endLine: 2,
    body: 'rename this var',
    branch: 'test-roundtrip',
  });
  assert.equal(status, 200);
  assert.ok(data.comment.bodyHtml, 'server renders markdown');
  const listed = await (await fetch(base + '/api/comments?branch=test-roundtrip')).json();
  assert.ok(listed.comments.some((c) => c.id === data.comment.id));
});

test('reply must reference an existing root and cannot nest', async () => {
  const branch = 'test-replies';
  const root = addComment(repoRoot, { body: 'root', branch });
  const ok = await post('/api/comments', { parentId: root.id, body: 'reply' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.comment.parentId, root.id);

  const nested = await post('/api/comments', { parentId: ok.data.comment.id, body: 'nope' });
  assert.equal(nested.status, 400);

  const orphan = await post('/api/comments', { parentId: 'ffffffff', body: 'nope' });
  assert.equal(orphan.status, 404);
});

test('approve endpoint persists approved flag', async () => {
  const c = addComment(repoRoot, { body: 'x', branch: 'test-approve' });
  const { status, data } = await post(`/api/comments/${c.id}/approve`, { approved: true });
  assert.equal(status, 200);
  assert.equal(data.comment.approved, true);
  const stored = listComments(repoRoot, 'test-approve').find((x) => x.id === c.id);
  assert.equal(stored.approved, true);
});

test('clear returns a bare number (regression: was [object Object])', async () => {
  const branch = 'test-clear';
  addComment(repoRoot, { body: 'x', branch });
  const { data } = await post('/api/comments/clear', { branch });
  assert.equal(typeof data.cleared, 'number');
  assert.ok(data.cleared >= 1);
  const undo = await post('/api/comments/restore');
  assert.equal(typeof undo.data.restored, 'number');
  assert.equal(undo.data.restored, data.cleared);
});

test('send skips threads whose last message is from pi (regression: re-sending)', async () => {
  const branch = 'test-send-filter';
  const answered = addComment(repoRoot, { body: 'already answered', branch });
  addComment(repoRoot, { body: 'proposal', author: 'pi', parentId: answered.id, branch });
  addComment(repoRoot, { body: 'fresh question', branch });

  const { status, data } = await post('/api/send', { branch });
  assert.equal(status, 200);
  assert.equal(data.sent, 1, 'answered threads are not re-sent');
  await waitForIdle();
});

test('send rejects when nothing is pending', async () => {
  const branch = 'test-send-empty';
  const root = addComment(repoRoot, { body: 'will be answered', branch });
  addComment(repoRoot, { body: 'proposal', author: 'pi', parentId: root.id, branch });
  const { status, data } = await post('/api/send', { branch });
  assert.equal(status, 400);
  assert.match(data.error, /no open comments/);
});

test('scoped send re-sends only the thread named by commentId', async () => {
  const branch = 'test-send-scoped';
  const target = addComment(repoRoot, { body: 're-ask me', branch });
  addComment(repoRoot, { body: 'unrelated pending thread', branch });

  const { status, data } = await post('/api/send', { branch, commentId: target.id });
  assert.equal(status, 200);
  assert.equal(data.sent, 1, 'only the scoped thread is sent');
  await waitForIdle();
});

test('scoped send refuses a thread that is not waiting on pi', async () => {
  const branch = 'test-send-scoped-idle';
  const root = addComment(repoRoot, { body: 'already answered', branch });
  addComment(repoRoot, { body: 'proposal', author: 'pi', parentId: root.id, branch });

  const { status, data } = await post('/api/send', { branch, commentId: root.id });
  assert.equal(status, 400);
  assert.match(data.error, /not waiting on pi/);
});

test('send parses marker-tagged replies into pi comments', async () => {
  const branch = 'test-send-replies';
  const root = addComment(repoRoot, { body: 'please fix', branch });
  runPiImpl = async () =>
    `<!-- pidiff:reply ${root.id} -->\nHere is a proposed fix.\n<!-- /pidiff:reply -->`;
  try {
    const { status, data } = await post('/api/send', { branch });
    assert.equal(status, 200);
    assert.equal(data.sent, 1);
    await waitForIdle();
    const thread = listComments(repoRoot, branch);
    const piReply = thread.find((c) => c.author === 'pi' && c.parentId === root.id);
    assert.ok(piReply, 'tagged reply became a pi comment in the thread');
    assert.match(piReply.body, /proposed fix/);
  } finally {
    runPiImpl = async () => 'OK';
  }
});

test('pi runner failure is surfaced, not crashed', async () => {
  const branch = 'test-send-fail';
  addComment(repoRoot, { body: 'boom', branch });
  runPiImpl = async () => {
    throw new Error('provider down');
  };
  try {
    const { status, data } = await post('/api/send', { branch });
    assert.equal(status, 200, 'send accepts the batch before running');
    await waitForIdle();
    const stillOpen = listComments(repoRoot, branch).filter((c) => c.author === 'user');
    assert.ok(stillOpen.length >= 1, 'comment stays open when pi fails');
    assert.equal(data.sent, 1);
  } finally {
    runPiImpl = async () => 'OK';
  }
});

test('apply-approved refuses when nothing is approved', async () => {
  const branch = 'test-apply-empty';
  const root = addComment(repoRoot, { body: 'unapproved', branch });
  addComment(repoRoot, { body: 'proposal', author: 'pi', parentId: root.id, branch });
  const { status, data } = await post('/api/apply-approved', { branch });
  assert.equal(status, 400);
  assert.match(data.error, /no approved proposals/);
});

test('apply-approved resolves the approved thread after the run', async () => {
  const branch = 'test-apply-real';
  const root = addComment(repoRoot, { body: 'fix me', branch });
  addComment(repoRoot, { body: 'proposal text', author: 'pi', parentId: root.id, branch });
  await post(`/api/comments/${root.id}/approve`, { approved: true });
  runPiImpl = async () => '<!-- pidiff:summary -->Applied one fix.<!-- /pidiff:summary -->';
  try {
    const { status, data } = await post('/api/apply-approved', { branch });
    assert.equal(status, 200);
    assert.equal(data.applying, 1);
    await waitForIdle();
    const done = listComments(repoRoot, branch).find((c) => c.id === root.id);
    assert.equal(done.status, 'resolved', 'approved thread resolved after apply');
    assert.equal(done.approved, false);
    const summary = listComments(repoRoot, branch).find((c) =>
      /Applied one fix/.test(c.body)
    );
    assert.ok(summary, 'summary reply added to the thread');
    assert.match(summary.body, /Applied one fix/);
  } finally {
    runPiImpl = async () => 'OK';
  }
});

test('comment routes 400 cleanly without a repo', async () => {
  const app = createServer({});
  const s = app.listen(0);
  const b = `http://localhost:${s.address().port}`;
  const res = await fetch(b + '/api/comments', { method: 'POST', body: '{}' });
  assert.equal(res.status, 400);
  s.close();
});

async function waitForIdle() {
  for (let i = 0; i < 100; i++) {
    const h = await (await fetch(base + '/healthz')).json();
    if (!h.busy) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail('server still busy after 10s');
}

test('markdown links cannot leak via protocol-relative URLs and carry rel', async () => {
  const { data } = await post('/api/comments', {
    filePath: 'app.js',
    side: 'new',
    startLine: 2,
    endLine: 2,
    body: '[rel](//evil.example/x) [abs](https://example.com/y)',
    branch: 'test-links',
  });
  const html = data.comment.bodyHtml;
  assert.doesNotMatch(html, /href="\/\/evil\.example/);
  assert.match(html, /href="https:\/\/example\.com\/y"/);
  assert.match(html, /rel="noopener noreferrer"/);
});
