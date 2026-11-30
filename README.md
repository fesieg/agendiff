# pidiff

Review it before it's a pull request. A local, GitHub-style diff viewer with pi in the loop: comment on your changes in bulk, send them to pi in one batch, and get reasoning plus a proposed fix back in the same UI. Nothing touches your working tree until you approve it.

Internal tool. Not published to npm; the intended distribution is this git repo.

## How it works

1. `/pidiff` serves your working-tree diff (or `?diff=branch` / `?base=<ref>`) as a Files-changed-style view.
2. Comment anywhere in the diff.
3. **Send all comments to pi** — a headless pi session gets every comment plus the code quoted around it.
4. Pi replies in each thread with reasoning and a proposed fix. Nothing is edited yet.
5. **Approve** individually, then **Apply approved** — a second headless pi session applies the approved fixes to your working tree.
6. **Reject & close** dismisses a proposal; **Reject & re-ask pi** sends just that thread back for an alternative.

## Install (colleague)

Requires Node 22+ and pi, with a provider configured — pidiff uses your default model and settings.

```sh
pi install git:<repo-url>@<tag>     # e.g. git:github.com/your-org/pidiff@v0.1.0
```

Pi clones the repo at the tag, installs the dependencies, and registers the extension. Then, from inside any repo:

```
/pidiff            # review the repo pi is running in
/pidiff <path>     # review another repo
/pidiff-stop       # stop the review server for this repo
```

`pi remove <same-source>` uninstalls it.

## Standalone (optional)

```sh
npm install
node bin/pidiff.js [repoPath] [--base <ref>] [--port <n>] [--no-open]

npm test
```

- `--base <ref>` — review a branch or commit instead of your working-tree changes
- `--port <n>` — default 4711; falls back within 4711-4720, exits if all ten are busy
- `--no-open` — skip opening the browser

## Notes

- Comments live in SQLite at `~/.pidiff/<repo-hash>/review.db`. The reviewed repo is only modified by an approved apply run, via pi.
- The server binds `127.0.0.1` only, and rejects non-loopback `Host`/`Origin` requests. Requests drive a pi session that can run bash and edit files in the repo you are reviewing, so treat the port as privileged and don't proxy it.
- Layout: `extensions/pidiff/index.ts` (pi entry: `/pidiff`, `/pidiff-stop`), `bin/pidiff.js` (server entry, child process), `src/`, `public/`, `views/`.

## Credits and license

Based on [prequel](https://github.com/mdesjardins/prequel) by Mike Desjardins — the diff UI, rendering pipeline, and comment store are adapted from it. pidiff replaces the Claude-export flow with a built-in pi-in-the-loop.

GPL-3.0-or-later, inherited from prequel. See LICENSE.
