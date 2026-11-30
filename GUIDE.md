# pidiff guide

Local review tool: view your git diff in a browser, comment on lines, and let pi propose and apply fixes — nothing changes in your working tree until you approve.

## Starting

Inside pi: `/pidiff` (current repo) or `/pidiff <path>`. The extension opens the browser and `/pidiff-stop` shuts it down.

Running the server directly also works:

```sh
node bin/pidiff.js [path] [--base <ref>] [--port <n>]
```

- No path: reviews the current directory.
- Defaults: port 4711 (falls back to a free port within 4711-4720, exits if all ten are busy), base ref `main` when set.
- `--no-open` skips opening the browser.

## Header

- **Ref pills** — the diff's "from" and "into" refs. One pill when both are the same.
- **View toggle** — Split (side-by-side) or Unified (single column).
- **Changes toggle**:
  - **Working** — uncommitted + untracked changes only (the everyday mode).
  - **Branch** — committed changes on this branch vs the base ref.
  - **All** — both combined.
- `?base=<ref>` overrides the base for branch/all mode. If the ref doesn't resolve, the page shows the built-in sample diff and an error note.

## Commenting

- Click the `+` in the gutter (or drag across lines) to comment; the file-header button comments on a whole file.
- Threads render inline under the line. Collapse/expand with the chevron; state is remembered.
- Resolve/reopen, reply, and delete per thread. Deleted roots take their replies.
- **Clear** wipes the review; a toast lets you undo (the backup survives server restarts).

## Send to pi

1. Write one or more comments.
2. **Send to pi** (bottom center) — appears only when threads are pending (your comment is the last message in the thread).
3. pi replies inline with reasoning and a proposed fix. It never edits files in this phase.
4. **Approve** a proposal, then **Apply approved** (bottom bar, visible when approvals are pending) — a fresh pi session edits the working tree. Undo with git.
5. **Reject & close** dismisses the proposal and closes the thread (reopen it with **Reopen** at any time). **Reject & re-ask pi** records the rejection in the thread and sends just that one back to pi for an alternative. Neither touches your files.

While pi works, the top-right badge shows the state and further sends are rejected.

## URL parameters

| Param | Values | Meaning |
| --- | --- | --- |
| `diff` | `working` `branch` `all` | which changes to show |
| `view` | `split` `unified` | layout |
| `base` | any git ref | base for branch/all mode |
| `mode` | `light` `dark` | force color scheme |
| `live` | `0` | disable live updates (SSE) |

## Data and internals

- Comments live in `~/.pidiff/<hash-of-repo>/review.db` (SQLite). Clearing backs up to a table in the same DB; undo restores it.
- Assets are cache-busted per server process — restart and reload to pick up code changes.
- Without a repo, the server renders a sample diff; comment routes return 400.

## Tests

```sh
npm test
```

Store unit tests, HTTP integration tests against a throwaway git repo (pi runner stubbed), prompt/parsing tests, and a jsdom suite for the comment UI state machine. ~2s, no network.
