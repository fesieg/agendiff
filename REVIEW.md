# pidiff — Pre-release review (security / style / simplicity)

Date: 2026-09-17 · Scope: full repo (~5.1k lines) · Tests: 31 pass, 0 fail

**Context:** parallel review subagents were interrupted before producing reports; findings below come from direct review of all source files.

## Verdict: Needs changes before release

Solid architecture (git via `execFile` arg arrays, path-traversal guard in `getBlobLines`, parameterised SQLite, `localhost` URL). Three security fixes and one dependency pin block release.

---

## Security

### P0 — Server binds all network interfaces
`bin/pidiff.js:48` — `app.listen(port)` with no host binds `0.0.0.0`/`::`. The printed URL says `localhost`, but anyone on your LAN can reach it. `POST /api/send` and `POST /api/apply-approved` start a pi agent with `bash`/`edit`/`write` tools **in your repository** — LAN exposure turns this into remote code execution against anyone running pidiff.

Fix: `app.listen(port, '127.0.0.1')`.

### P1 — No Host header validation → DNS rebinding
Any website can rebind a hostname to `127.0.0.1`; the victim's browser then has a same-origin connection to pidiff, bypassing CORS entirely. Attacker JS can read `/api/comments`, inject comments, and fire `/api/send` / `/api/apply-approved`. A simple middleware rejecting unexpected `Host` headers (or a per-session token in the page + required header) closes this.

### P1 — Unsanitised markdown → stored XSS
- `src/server.js:28` — `marked.parse(c.body)` with no sanitizer (marked dropped `sanitize` in v5).
- `public/js/comments.js:135` — result injected raw via template → `insertAdjacentHTML`/`innerHTML`.

Comment bodies come from the user **and from pi model output** (`/api/send` → `addComment(author: 'pi')`). Malicious repo content can prompt-inject the agent into emitting `<script>`/`<img onerror>` into the reply, which executes in the review UI. Fix: sanitize `bodyHtml` (DOMPurify server-side or client-side) or strip tags before `marked.parse`.

### P1 — `npm audit`: 1 high, 3 moderate
`express 4.22.2 → body-parser → qs` advisory chain (GHSA-x5fp-wj9c-mxmx, GHSA-4mjr-xmp4-gh2g). `npm audit fix` available.

### P2 — Client `escapeHtml` doesn't escape quotes
`public/js/comments.js:35` — escapes `& < >` but not `"`. Not currently used in attribute context, but the same function name in `src/render/renderer.js:6` **does** escape `"` — divergent behavior is a footgun. Add `"` → `&quot;` for consistency.

### Verified OK
- `src/git/gitService.js:11` — `execFile('git', [...args])`, no shell interpolation.
- `src/git/gitService.js:155-158` — traversal guard (`startsWith(repoRoot + sep)`) on `/api/context` WORKTREE reads.
- `rev` param constrained to `HEAD|WORKTREE`; `branch`/`base`/`mode` only reach `execFile` argv, never a shell.
- `express.json({ limit: '1mb' })` bounds body size; JSON content-type also blocks classic form-based CSRF.
- No secrets logged; comments stored in `~/.pidiff/<sha256-prefix>/review.db`, outside the reviewed repo.

## Simplicity / style

- **P1 — `escapeHtml` implemented 3×** (`src/render/renderer.js`, `src/render/highlighter.js`, `public/js/comments.js`) with inconsistent quote handling. Extract one shared impl (or at least make them identical).
- **P2 — `src/server.js` is 434 lines** with inline route handlers; readable but at the size where splitting routes (comments / pi / SSE) into modules would pay off on next feature.
- **P2 — `commentStore.dbPath` calls `mkdirSync` on every invocation** (`src/comments/commentStore.js:17`); mkdir once at module/first-open instead.
- **P2 — duplicate table DDL** in `commentStore.js` (`comments` + `cleared_comments` share 15 identical column definitions).

## Test coverage

- **P1 — no tests for `git/diffParser.js`, `render/renderer.js`, `render/wordDiff.js`, `git/gitService.js`.** diffParser and wordDiff are pure functions — cheapest meaningful win. Renderer is where escaping lives; a test asserting `escapeHtml` output on adversarial file names would lock in the XSS safety.
- Store/server/prompt tests (228+119+79 lines) are behaviour-oriented — good.

## npm release hygiene

- **P1 — `"@earendil-works/pi-coding-agent": "*"`** — wildcard range resolves to whatever is newest at install time; a breaking upstream change breaks every install. Pin to an exact/minor range.
- **P2 — missing `repository`, `bugs`, `homepage`, `keywords`, `author` fields** in package.json — npm page will show empty metadata.
- **P2 — `CONTRIBUTING` contains only `Don't.`** (6 bytes) — either write it or drop it.
- OK: `bin/pidiff.js` shebang present; `files` field correct (README/LICENSE auto-included); `engines.node >= 22` justified by `node:sqlite`; LICENSE (GPL-3.0 full text) matches `license: GPL-3.0-or-later`. Note: GPL-3.0 is restrictive for an npm library — fine for a standalone tool, but be aware it discourages commercial adoption.

## Suggested fix order

1. Bind `127.0.0.1` + Host header check (P0/P1, ~10 lines)
2. Sanitize markdown bodies (P1)
3. `npm audit fix` + pin pi dep (P1)
4. Tests for diffParser/renderer (P1)
5. Metadata fields, dedupe escapeHtml (P2)
