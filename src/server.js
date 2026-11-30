import express from 'express';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs/promises';
import { renderDiff, renderFileTree } from './render/renderer.js';
import { highlightDiff, highlightLines } from './render/highlighter.js';
import { annotateWordDiffs } from './render/wordDiff.js';
import { getDiff, getBlobLines, repoFingerprint } from './git/gitService.js';
import { parseDiff, inferLanguage } from './git/diffParser.js';
import { sampleDiff } from './sampleDiff.js';
import {
  listComments,
  addComment,
  getComment,
  updateComment,
  deleteComment,
  clearComments,
  restoreCleared,
} from './comments/commentStore.js';
import { buildProposePrompt, buildApplyPrompt, parseTaggedReplies } from './pi/prompt.js';
import { runPi as defaultRunPi } from './pi/runner.js';
import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';

marked.setOptions({ breaks: true });

// Comment bodies are user- and model-authored (pi replies inline), so rendered
// markdown must never carry executable HTML. Allowlist, not denylist.
const MARKDOWN_OPTIONS = {
  allowedTags: [
    'p', 'br', 'strong', 'em', 'del', 's', 'code', 'pre', 'blockquote',
    'ul', 'ol', 'li', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
  ],
  allowedAttributes: {
    a: ['href', 'title', 'rel'], // rel is set by transformTags below
    code: ['class'],
    pre: ['class'],
    th: ['align'],
    td: ['align'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  disallowedTagsMode: 'discard',
  allowProtocolRelative: false, // comment markdown must not link off-site by default
  transformTags: {
    a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer' }),
  },
};

function withHtml(c) {
  return { ...c, bodyHtml: sanitizeHtml(marked.parse(c.body || ''), MARKDOWN_OPTIONS) };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

const DIFF_MODES = ['all', 'branch', 'working'];

// One version string per server process.
const startedAt = Date.now().toString(36);
const assetVersion = () => `${startedAt}.${process.pid}`;

// runPi is injectable so tests can stub the pi runner.
export function createServer({ repoRoot = null, defaultBase = null, runPi = defaultRunPi } = {}) {
  const app = express();

  // Loopback-only guard. The UI drives an embedded pi agent that can run bash,
  // edit, and write inside the reviewed repo, so a browser tricked into
  // reaching this server (DNS rebinding, cross-site request) must not drive it.
  const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
  const hostnameOf = (hostHeader) => {
    const value = String(hostHeader || '');
    if (value.startsWith('[')) return value.slice(0, value.indexOf(']') + 1).toLowerCase();
    return value.split(':')[0].toLowerCase();
  };

  app.use((req, res, next) => {
    if (!LOOPBACK_HOSTS.has(hostnameOf(req.headers.host))) {
      return res.status(403).type('text/plain').send('forbidden host');
    }
    const origin = req.headers.origin;
    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (isWrite && origin && !LOOPBACK_ORIGIN.test(String(origin))) {
      return res.status(403).type('text/plain').send('forbidden origin');
    }
    next();
  });

  app.set('view engine', 'ejs');
  app.set('views', path.join(projectRoot, 'views'));

  app.use(express.json({ limit: '1mb' }));
  app.use('/static', express.static(path.join(projectRoot, 'public')));
  app.use(
    '/vendor/primer',
    express.static(path.join(projectRoot, 'node_modules/@primer/primitives/dist/css'))
  );

  app.get('/', async (req, res) => {
    // ?view=split|unified (layout); ?mode=light|dark (color); default auto.
    const view = req.query.view === 'unified' ? 'unified' : 'split';
    const colorMode = ['light', 'dark'].includes(req.query.mode) ? req.query.mode : 'auto';
    // ?diff=all|branch|working (which changes to show); ?base=<ref>.
    const diffMode = DIFF_MODES.includes(req.query.diff) ? req.query.diff : 'working';
    const requestedBase =
      (typeof req.query.base === 'string' && req.query.base ? req.query.base : null) || defaultBase;

    let diff;
    let head;
    let base;
    let error = null;

    if (repoRoot) {
      try {
        const result = await getDiff(repoRoot, { base: requestedBase, mode: diffMode });
        diff = parseDiff(result.patch);
        head = result.head;
        base = result.base;
      } catch (err) {
        error = err.message;
      }
    }

    if (!diff) {
      // No repo (or git failed): fall back to the built-in sample so the UI
      // still demonstrates. `error` surfaces any git failure.
      diff = sampleDiff;
      head = sampleDiff.head;
      base = sampleDiff.base;
    }

    annotateWordDiffs(diff); // intra-line changed ranges (before highlighting)
    await highlightDiff(diff); // attaches per-line highlighted HTML in place
    // Which revision the "new" side comes from, for context expansion:
    // branch mode diffs against HEAD; all/working show the working tree.
    const rev = repoRoot && diffMode === 'branch' ? 'HEAD' : 'WORKTREE';
    const { filesHtml, summary } = renderDiff(diff, { view, rev });
    const treeHtml = diff.files.length ? renderFileTree(diff) : '';
    res.render('review', {
      repoPath: repoRoot || process.cwd(),
      isRepo: Boolean(repoRoot),
      base,
      head,
      diffMode,
      colorMode,
      view,
      error,
      filesHtml,
      treeHtml,
      summary,
      commentsEnabled: Boolean(repoRoot),
      // Cache-bust static assets: changes with the server process, so a
      // restarted server never serves stale JS/CSS from the browser cache.
      assetVersion: assetVersion(),
    });
  });

  // On-demand context lines for hunk expansion.
  // ?path=&rev=HEAD|WORKTREE&start=&end= (new-side line numbers, 1-based).
  app.get('/api/context', async (req, res) => {
    if (!repoRoot) return res.status(400).json({ error: 'no repo' });
    const filePath = String(req.query.path || '');
    const rev = req.query.rev === 'HEAD' ? 'HEAD' : 'WORKTREE';
    const start = parseInt(req.query.start, 10);
    const end = parseInt(req.query.end, 10);
    if (!filePath || !Number.isFinite(start) || !Number.isFinite(end)) {
      return res.status(400).json({ error: 'bad params' });
    }
    try {
      const { lines, from, eof } = await getBlobLines(repoRoot, { rev, path: filePath, start, end });
      const html = await highlightLines(lines, inferLanguage(filePath));
      res.json({ from, eof, lines, html });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- live updates (SSE) -------------------------------------------------
  // Every mutation is broadcast so open pages reflect changes made elsewhere —
  // notably by pi working the review through the API.
  const sseClients = new Set();

  // `origin` is the client id sent by whoever made the change; that client
  // already applied it locally and skips its own echo.
  function emit(type, data, req) {
    const payload = JSON.stringify({ type, origin: req?.get('x-pidiff-client') || null, ...data });
    for (const client of sseClients) {
      try {
        client.write(`data: ${payload}\n\n`);
      } catch {
        /* dropped connection; the close handler will evict it */
      }
    }
  }

  // Comments stream live, but the diff itself is rendered server-side at page
  // load — so code edited after that (by pi applying a fix, or by the user in an
  // editor) goes stale on screen. Poll for repo changes while a page is watching,
  // and tell it so it can refresh.
  let lastFingerprint = null;
  let watchTimer = null;

  async function pollRepo() {
    if (!repoRoot) return;
    try {
      const fp = await repoFingerprint(repoRoot);
      if (lastFingerprint !== null && fp !== lastFingerprint) emit('diff.changed', {});
      lastFingerprint = fp;
    } catch {
      /* transient git failure (e.g. mid-rebase index.lock) — try again next tick */
    }
  }

  // Only poll while someone is watching, so an idle server does no git work.
  function syncWatcher() {
    const shouldWatch = repoRoot && sseClients.size > 0;
    if (shouldWatch && !watchTimer) {
      lastFingerprint = null; // re-baseline; don't fire for changes made while nobody watched
      pollRepo();
      watchTimer = setInterval(pollRepo, 1500);
      watchTimer.unref?.(); // never hold the process open
    } else if (!shouldWatch && watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  }

  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    sseClients.add(res);
    syncWatcher();
    // Comment-only frames keep the connection from idling out.
    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 25000);
    req.on('close', () => {
      clearInterval(ping);
      sseClients.delete(res);
      syncWatcher();
    });
  });

  // --- review comments ---------------------------------------------------
  app.get('/api/comments', async (req, res) => {
    if (!repoRoot) return res.json({ comments: [] });
    const branch = req.query.branch ? String(req.query.branch) : null;
    const comments = await listComments(repoRoot, branch);
    res.json({ comments: comments.map(withHtml) });
  });

  app.post('/api/comments', async (req, res) => {
    if (!repoRoot) return res.status(400).json({ error: 'no repo' });
    const b = req.body || {};

    // A reply carries only { parentId, body } — it inherits its anchor from the
    // comment it answers, so the two can never drift apart.
    if (b.parentId) {
      const parent = await getComment(repoRoot, String(b.parentId));
      if (!parent) return res.status(404).json({ error: 'parent not found' });
      if (parent.parentId) return res.status(400).json({ error: 'cannot reply to a reply' });
      if (!b.body) return res.status(400).json({ error: 'bad params' });
      const reply = await addComment(repoRoot, {
        parentId: parent.id,
        filePath: parent.filePath,
        side: parent.side,
        startLine: parent.startLine,
        endLine: parent.endLine,
        body: String(b.body),
        branch: parent.branch ?? null,
        lineSnapshot: [],
      });
      emit('comment.created', { comment: withHtml(reply) }, req);
      return res.json({ comment: withHtml(reply) });
    }

    const side = b.side === 'old' ? 'old' : b.side === 'file' ? 'file' : 'new';
    // file-level comments aren't tied to a line
    const startLine = side === 'file' ? 0 : Number(b.startLine);
    const endLine = side === 'file' ? 0 : Number(b.endLine);
    if (!b.filePath || !b.body || (side !== 'file' && !Number.isFinite(startLine))) {
      return res.status(400).json({ error: 'bad params' });
    }
    const comment = await addComment(repoRoot, {
      filePath: String(b.filePath),
      side,
      startLine,
      endLine: Number.isFinite(endLine) ? endLine : startLine,
      body: String(b.body),
      branch: b.branch ? String(b.branch) : null,
      lineSnapshot: Array.isArray(b.lineSnapshot) ? b.lineSnapshot.map(String) : [],
      parentId: null,
    });
    emit('comment.created', { comment: withHtml(comment) }, req);
    res.json({ comment: withHtml(comment) });
  });

  app.patch('/api/comments/:id', async (req, res) => {
    if (!repoRoot) return res.status(400).json({ error: 'no repo' });
    const b = req.body || {};
    const patch = {};
    if (typeof b.body === 'string') patch.body = b.body;
    if (b.status === 'open' || b.status === 'resolved') patch.status = b.status;
    const comment = await updateComment(repoRoot, req.params.id, patch);
    if (!comment) return res.status(404).json({ error: 'not found' });
    emit('comment.updated', { comment: withHtml(comment) }, req);
    res.json({ comment: withHtml(comment) });
  });

  app.delete('/api/comments/:id', async (req, res) => {
    if (!repoRoot) return res.status(400).json({ error: 'no repo' });
    const removed = await deleteComment(repoRoot, req.params.id);
    if (removed) emit('comment.deleted', { id: req.params.id }, req);
    res.json({ removed });
  });

  // Bulk clear (with undo) for a clean slate between review rounds.
  app.post('/api/comments/clear', async (req, res) => {
    if (!repoRoot) return res.status(400).json({ error: 'no repo' });
    const branch = req.body?.branch ? String(req.body.branch) : null;
    const { cleared } = await clearComments(repoRoot, branch);
    emit('comments.reset', {}, req);
    res.json({ cleared });
  });

  app.post('/api/comments/restore', async (req, res) => {
    if (!repoRoot) return res.status(400).json({ error: 'no repo' });
    const { restored } = await restoreCleared(repoRoot);
    emit('comments.reset', {}, req);
    res.json({ restored });
  });

  // --- pi in the loop -------------------------------------------------------
  // Comments flow in batches: send every open top-level user comment to a
  // fresh headless pi session; pi replies with proposals only. Proposals are
  // applied on a second round trip, after explicit approval in the UI.
  let piBusy = false;

  // Replies grouped by root thread, oldest first (timestamps are ISO strings).
  function repliesByRoot(all) {
    const map = new Map();
    for (const c of all) {
      if (c.parentId) map.set(c.parentId, [...(map.get(c.parentId) || []), c]);
    }
    for (const list of map.values()) {
      list.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    }
    return map;
  }

  // A thread is pending while the user has the last word: pi answered nothing
  // yet, or the user replied after pi's last answer. Proposals wait on you.
  function pendingFor(replies, rootId) {
    const last = (replies.get(rootId) || []).pop();
    return !last || last.author !== 'pi';
  }

  async function runPiBatch({ build, onDone }) {
    piBusy = true;
    emit('pidiff.busy', { busy: piBusy });
    try {
      const text = await runPi({ cwd: repoRoot, prompt: build() });
      onDone(text);
    } catch (err) {
      emit('pidiff.error', { message: String(err?.message || err) });
    } finally {
      piBusy = false;
      emit('pidiff.busy', { busy: piBusy });
    }
  }

  // Send open top-level user comments to pi in one batch, or — when the body
  // carries a commentId ("Reject & re-ask pi") — just that one thread.
  app.post('/api/send', async (req, res) => {
    if (!repoRoot) return res.status(400).json({ error: 'no repo' });
    if (piBusy) return res.status(409).json({ error: 'pi is already working' });
    const branch = req.body?.branch ? String(req.body.branch) : null;
    const onlyId = req.body?.commentId ? String(req.body.commentId) : null;
    const all = await listComments(repoRoot, branch);
    const replies = repliesByRoot(all);
    // Only threads whose last message is from the user: pi hasn't answered
    // yet, or the user replied after pi's last answer. Threads waiting on an
    // approve/reject decision are not re-sent.
    const open = all.filter((c) => {
      if (c.parentId || c.author !== 'user' || c.status !== 'open') return false;
      if (onlyId && c.id !== onlyId) return false;
      return pendingFor(replies, c.id);
    });
    if (!open.length) {
      return res.status(400).json({
        error: onlyId ? 'that thread is not waiting on pi' : 'no open comments to send',
      });
    }

    res.json({ sent: open.length });
    await runPiBatch({
      build: () => buildProposePrompt(repoRoot, branch, open),
      onDone: async (text) => {
        const replies = parseTaggedReplies(text, 'reply');
        for (const r of replies) {
          if (!open.some((c) => c.id === r.id)) continue;
          const reply = await addComment(repoRoot, {
            body: r.body,
            author: 'pi',
            parentId: r.id,
            branch,
            lineSnapshot: [],
          });
          emit('comment.created', { comment: withHtml(reply) });
        }
      },
    });
  });

  // Approve or reject a proposal for application.
  app.post('/api/comments/:id/approve', async (req, res) => {
    if (!repoRoot) return res.status(400).json({ error: 'no repo' });
    const comment = await getComment(repoRoot, req.params.id);
    if (!comment) return res.status(404).json({ error: 'not found' });
    const updated = await updateComment(repoRoot, req.params.id, {
      approved: Boolean(req.body?.approved),
    });
    emit('comment.updated', { comment: withHtml(updated) }, req);
    res.json({ comment: withHtml(updated) });
  });

  // Apply every approved proposal. Pi edits the working tree directly.
  app.post('/api/apply-approved', async (req, res) => {
    if (!repoRoot) return res.status(400).json({ error: 'no repo' });
    if (piBusy) return res.status(409).json({ error: 'pi is already working' });
    const branch = req.body?.branch ? String(req.body.branch) : null;
    const all = await listComments(repoRoot, branch);
    const replies = repliesByRoot(all);
    const approved = [];
    for (const c of all) {
      if (!c.approved || c.parentId || c.author !== 'user') continue;
      const lastPi = (replies.get(c.id) || []).filter((r) => r.author === 'pi').pop();
      if (lastPi) approved.push({ comment: c, proposal: lastPi.body });
    }
    if (!approved.length) return res.status(400).json({ error: 'no approved proposals' });

    res.json({ applying: approved.length });
    await runPiBatch({
      build: () => buildApplyPrompt(repoRoot, branch, approved),
      onDone: async (text) => {
        for (const { comment } of approved) {
          const updated = await updateComment(repoRoot, comment.id, {
            approved: false,
            status: 'resolved',
          });
          if (updated) emit('comment.updated', { comment: withHtml(updated) });
        }
        const summaries = parseTaggedReplies(text, 'summary');
        if (summaries.length) {
          const summary = await addComment(repoRoot, {
            body: summaries[0].body,
            author: 'pi',
            parentId: approved[0].comment.id,
            branch,
            lineSnapshot: [],
          });
          emit('comment.created', { comment: withHtml(summary) });
        }
      },
    });
  });

  // Identifies this server and the repo it serves.
  app.get('/healthz', (req, res) => res.json({ ok: true, app: 'pidiff', repoRoot, busy: piBusy }));

  return app;
}
