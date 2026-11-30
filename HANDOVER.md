# pidiff — handing this to someone else

Everything below is what a colleague needs to run pidiff on their own machine.

## What it is

A local, GitHub-Files-changed-style viewer for your git diff. You comment on lines,
hit **Send to pi**, and pi replies in the thread with reasoning and a proposed fix.
Nothing is written to the working tree until you approve a proposal and hit
**Apply approved**.

## Prerequisites

| Need | Why |
| --- | --- |
| **Node >= 22.5** | the comment store uses `node:sqlite` (`DatabaseSync`) |
| **git** | the diff is read by shelling out to the `git` CLI |
| **pi** (`@earendil-works/pi-coding-agent`) with a provider configured | only needed for **Send to pi** / **Apply approved**. The diff view and commenting work without it, but the dependency must still be installed for the server to start. |

## Install

From the unpacked directory:

```sh
npm install                 # installs express, ejs, marked, shiki, open, pi
npm install -g .            # optional: puts `pidiff` on your PATH
```

Without the global install, run it as `node bin/pidiff.js ...` instead of `pidiff ...`.

## Run

```sh
pidiff [repoPath] [--base <ref>] [--port <n>] [--no-open]
```

- no `repoPath` — reviews the current directory
- `--base <ref>` — review a branch/commit instead of your uncommitted changes
- `--port <n>` — default `4711`, falls back to an OS-chosen free port
- `--no-open` — do not open a browser automatically

Example:

```sh
cd /path/to/your/repo
pidiff
```

The server binds **127.0.0.1 only** — it is not reachable from other machines, by design.

## Using it

1. The diff appears in split (side-by-side) or unified view; toggle in the header.
2. **Changes** toggle: `Working` (uncommitted), `Branch` (committed on this branch vs base), or `All`.
3. Click the `+` in the gutter, or drag across lines, to comment. `+` on the file header comments on the whole file.
4. **Send to pi** (bottom centre, only when threads are pending). pi replies inline. It does not edit anything yet.
5. **Approve** the proposals you want, then **Apply approved**. pi edits the working tree.
6. **Reject & close** dismisses a proposal and closes the thread; **Reject & re-ask pi** sends just that thread back to pi for a different proposal.
7. Undo with git — pidiff never commits.

Header badge shows pi's state while it works; further sends are rejected until it finishes.

## Where state lives

- Comments and replies: `~/.pidiff/<hash-of-repo>/review.db` (SQLite, outside the repo).
- The reviewed repository is not modified by pidiff itself. Only an approved apply run edits files, via pi.
- To reset everything: quit the server and `rm -rf ~/.pidiff`.

## Known limitations

- **Single user, loopback only.** No auth, no multi-user. One person, one machine.
- **No Host/Origin validation yet.** A malicious web page can resolve its own hostname to
  `127.0.0.1` and reach the API (DNS rebinding). Don't leave it running while browsing
  untrusted sites.
- **Comment markdown is not sanitized**, and pi's replies are rendered the same way.
  Treat comment bodies from untrusted sources as untrusted.
- **pi has `bash` and `write` tools** in the apply phase. It runs with your privileges
  inside the reviewed repo. Read the diff before approving.
- Requires an existing git repo. Pointing it at a non-git directory yields a raw git
  error, not a friendly message.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `pidiff: command not found` | you ran `npm install` but not `npm install -g .` — use `node bin/pidiff.js` |
| `Cannot find package 'node:sqlite'` / syntax error on start | Node < 22.5 |
| Server starts, but **Send to pi** errors | pi has no provider configured; run `pi` once and finish setup |
| Port already in use | it falls back to a random free port; check the printed URL |
| Browser did not open | `open` failed silently (headless/remote); copy the printed URL |
| npm warns about blocked install scripts | npm 12 blocks lifecycle scripts by default; if pi misbehaves, run `npm install-scripts ls` then `npm install-scripts approve <pkg>` (esbuild, protobufjs) |

## Uninstall

```sh
npm uninstall -g pidiff
rm -rf ~/.pidiff
```

## Optional: the pi extension

There is also a pi extension that starts/stops the server for the current repo from
inside a pi session (`/pidiff`, `/pidiff-stop`). It lives **outside** this directory,
so it is not included here. To use it, copy `pidiff.ts` into
`~/.pi/agent/extensions/` and point it at this checkout:

```sh
export PIDIFF_BIN=/path/to/pidiff/bin/pidiff.js   # or: $(which pidiff) after a global install
```
