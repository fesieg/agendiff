// jsdom suite for the comment UI state machine.
//
// Comments live in two places — the DOM and the `commentsById` map — and every
// derived control (Send to pi, the apply bar, the thread panel) reads the map.
// These tests drive the real script through DOM events and a stubbed fetch, and
// assert that both stay in sync: the bug they guard against is a mutation
// updating one and not the other, which silently strands the pi loop.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const SOURCE = readFileSync(new URL('../public/js/comments.js', import.meta.url), 'utf8');
const BRANCH = 'main';

// Minimal slice of the server-rendered page: one file with two commentable
// lines, the subnav buttons the script wires up, and the toast element.
function pageHtml() {
  return `<!doctype html><html data-comments-enabled="1" data-branch="${BRANCH}"><body>
    <button id="send-btn" hidden>Send to pi</button>
    <button id="clear-btn" hidden>Clear</button>
    <div id="toast" hidden></div>
    <div class="file" data-path="app.js">
      <table><tbody>
        <tr>
          <td class="blob-num commentable" data-side="new" data-comment-line="1"><button class="add-comment">+</button></td>
          <td class="blob-code"><span class="blob-code-inner">+const a = 1;</span></td>
        </tr>
        <tr>
          <td class="blob-num commentable" data-side="new" data-comment-line="2"><button class="add-comment">+</button></td>
          <td class="blob-code"><span class="blob-code-inner">+const bb = 22;</span></td>
        </tr>
      </tbody></table>
      <div class="file-comments"></div>
    </div>
  </body></html>`;
}

const root = (over = {}) => ({
  id: 'r1',
  timestamp: '2026-01-01T00:00:00.000Z',
  status: 'open',
  branch: BRANCH,
  filePath: 'app.js',
  side: 'new',
  startLine: 2,
  endLine: 2,
  body: 'please rename this',
  author: 'user',
  parentId: null,
  approved: false,
  ...over,
});

const piReply = (over = {}) => ({
  id: 'p1',
  timestamp: '2026-01-01T00:00:01.000Z',
  status: 'open',
  branch: BRANCH,
  filePath: 'app.js',
  side: 'new',
  startLine: 2,
  endLine: 2,
  body: 'proposed fix',
  author: 'pi',
  parentId: 'r1',
  approved: false,
  ...over,
});

// Boot the real script against a stubbed fetch. `handle` inspects the request
// and returns the JSON payload to respond with.
function boot(handle, initial = []) {
  const dom = new JSDOM(pageHtml(), {
    url: 'http://127.0.0.1:4711/',
    runScripts: 'outside-only',
  });
  const { window } = dom;
  const calls = [];
  // jsdom has no EventSource, so the script skips live updates entirely.
  delete window.EventSource;
  if (!window.CSS) window.CSS = {};
  if (!window.CSS.escape) window.CSS.escape = (value) => String(value);

  window.fetch = async (url, init = {}) => {
    const req = {
      path: String(url),
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : null,
    };
    calls.push(req);
    if (req.path.startsWith('/api/comments?')) return json({ comments: initial });
    const payload = handle(req);
    return json(payload === undefined ? {} : payload);
  };

  window.eval(SOURCE);
  return { window, calls };
}

function json(payload) {
  return { ok: payload.ok !== false, status: payload.status || 200, json: async () => payload };
}

// Let every pending promise in the script settle.
const settle = async () => {
  for (let i = 0; i < 25; i++) await Promise.resolve();
};

const $ = (window, sel) => window.document.querySelector(sel);
const sendBtn = (window) => window.document.getElementById('send-btn');
const clearBtn = (window) => window.document.getElementById('clear-btn');

test('a reply re-arms Send to pi (was: map left stale, button stayed hidden)', async (t) => {
  const { window } = boot(
    () => ({
      comment: {
        ...piReply({ id: 'r2', author: 'user', body: 'try the other name', timestamp: '2026-01-01T00:00:02.000Z', parentId: 'r1' }),
      },
    }),
    [root(), piReply()]
  );
  t.after(() => window.close());
  await settle();
  assert.equal(sendBtn(window).hidden, true, 'pi answered, nothing to send yet');

  $(window, '.comment-reply-btn').click();
  const form = $(window, '.comment-reply-compose .comment-compose');
  form.querySelector('.comment-input').value = 'try the other name';
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();

  assert.equal(sendBtn(window).hidden, false);
  assert.match(sendBtn(window).textContent, /Send 1 comment/);
});

test('both reject actions are offered, and the old ambiguous one is gone', async (t) => {
  const { window } = boot(() => ({}), [root(), piReply()]);
  t.after(() => window.close());
  await settle();

  assert.ok($(window, '[data-reject-close]'), 'Reject & close offered');
  assert.ok($(window, '[data-reject-reask]'), 'Reject & re-ask pi offered');
  assert.equal($(window, '[data-reject]'), null, 'single ambiguous Reject removed');
  assert.match($(window, '[data-reject-close]').textContent, /close/i);
  assert.match($(window, '[data-reject-reask]').textContent, /re-ask/i);
});

test('Reject & close resolves the thread and drops it from the panel', async (t) => {
  const { window } = boot(() => ({ comment: root({ status: 'resolved' }) }), [root(), piReply()]);
  t.after(() => window.close());
  await settle();
  assert.ok(window.document.getElementById('thread-panel'), 'thread listed while open');

  $(window, '[data-reject-close]').click();
  await settle();

  assert.equal(window.document.getElementById('thread-panel'), null, 'closed thread leaves the panel');
  assert.ok($(window, '.comment-resolved-pill'), 'card shows the closed state');
});

test('Reject & re-ask pi records the rejection and scopes the send to that thread', async (t) => {
  const { window, calls } = boot((req) => {
    if (req.path === '/api/send') return { sent: 1 };
    return {
      comment: piReply({
        id: 'r2',
        author: 'user',
        body: 'Rejected — please propose a different fix.',
        timestamp: '2026-01-01T00:00:02.000Z',
      }),
    };
  }, [root(), piReply()]);
  t.after(() => window.close());
  await settle();

  $(window, '[data-reject-reask]').click();
  await settle();

  const rejection = calls.find((c) => c.method === 'POST' && c.path === '/api/comments');
  assert.equal(rejection.body.parentId, 'r1', 'rejection posted into the thread');
  assert.match(rejection.body.body, /Rejected/);

  const send = calls.find((c) => c.path === '/api/send');
  assert.ok(send, 'a follow-up send was issued');
  assert.equal(send.body.commentId, 'r1', 'send scoped to the rejected thread');
});

test('Resolve refreshes the panel instead of leaving a stale entry', async (t) => {
  const { window } = boot(() => ({ comment: root({ status: 'resolved' }) }), [root(), piReply()]);
  t.after(() => window.close());
  await settle();
  assert.ok(window.document.getElementById('thread-panel'));

  $(window, '.comment-resolve').click();
  await settle();

  assert.equal(window.document.getElementById('thread-panel'), null);
});

test('Clear drops local state so no ghost threads survive', async (t) => {
  const { window } = boot((req) => (req.path === '/api/comments/clear' ? { cleared: 1 } : {}), [
    root(),
    piReply(),
  ]);
  t.after(() => window.close());
  await settle();
  assert.equal(clearBtn(window).hidden, false);

  clearBtn(window).click();
  await settle();

  assert.equal(sendBtn(window).hidden, true, 'nothing pending after a clear');
  assert.equal(clearBtn(window).hidden, true, 'no comments left to clear');
  assert.equal(window.document.getElementById('thread-panel'), null);
});

test('deleting a reply refreshes the derived UI', async (t) => {
  const { window } = boot((req) => (req.path === '/api/comments/r2' ? {} : {}), [
    root(),
    piReply({ id: 'r2', author: 'user', timestamp: '2026-01-01T00:00:02.000Z' }),
  ]);
  t.after(() => window.close());
  await settle();

  const replyCard = $(window, '.comment[data-comment-id="r2"]');
  replyCard.querySelector('.comment-delete').click();
  await settle();

  assert.equal($(window, '.comment[data-comment-id="r2"]'), null, 'card removed');
});

test('a new line comment arms Send to pi (was: compose never updated the map)', async (t) => {
  const { window } = boot(() => ({ comment: root({ id: 'r9' }) }), []);
  t.after(() => window.close());
  await settle();
  assert.equal(sendBtn(window).hidden, true, 'nothing to send initially');

  // Clicking the gutter "+" opens the compose form for that line.
  $(window, '.blob-num.commentable .add-comment').click();
  const form = $(window, '.comment-compose-row .comment-compose');
  assert.ok(form, 'compose opened on the clicked line');
  form.querySelector('.comment-input').value = 'rename this';
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();

  assert.equal(sendBtn(window).hidden, false, 'Send to pi armed by the new comment');
  assert.match(sendBtn(window).textContent, /Send 1 comment/);

test('the Send button posts a batch send, not a scoped one (was: click event leaked in as commentId)', async (t) => {
  const { window, calls } = boot((req) => (req.path === '/api/send' ? { sent: 1 } : {}), [root()]);
  t.after(() => window.close());
  await settle();
  assert.equal(sendBtn(window).hidden, false, 'one pending thread arms Send');

  sendBtn(window).click();
  await settle();

  const send = calls.find((c) => c.method === 'POST' && c.path === '/api/send');
  assert.ok(send, 'clicking Send issued a send request');
  assert.equal(send.body.commentId, undefined, 'batch send carries no commentId');
});
});
