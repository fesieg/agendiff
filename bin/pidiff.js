#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import open from 'open';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { base: null, port: null, noOpen: false, repoPath: process.cwd() };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') args.base = argv[++i];
    else if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--no-open') args.noOpen = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else rest.push(a);
  }
  if (rest.length > 0) args.repoPath = path.resolve(rest[0]);
  return args;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`pidiff — review it before it's a pull request, with pi in the loop

Usage:
  pidiff [repoPath] [options]

Options:
  --base <ref>   Diff against a base ref (branch, tag, or commit) instead of
                 reviewing your staged and unstaged changes.
  --port <n>     Port to serve on (default: 4711, falls back to the next free port).
  --no-open      Do not open a browser window automatically.

The UI lets you drop comments anywhere in the diff, then send them all to pi
in one batch. Pi replies in the UI with reasoning and a proposed fix; nothing
is applied until you approve it.
`);
  process.exit(0);
}

const { createServer } = await import(path.join(__dirname, '..', 'src', 'server.js'));

const app = createServer({ repoRoot: args.repoPath, defaultBase: args.base });

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = app
      .listen(port, '127.0.0.1')
      .once('listening', () => resolve(server.address().port))
      .once('error', reject);
  });
}

// Every server must land inside the range the extension scans, otherwise
// /pidiff-stop and duplicate detection cannot see it. So fall back to the next
// port in the range rather than letting the OS pick an arbitrary one.
const PORT_RANGE = Array.from({ length: 10 }, (_, i) => 4711 + i);
const candidates = args.port
  ? [args.port, ...PORT_RANGE.filter((p) => p !== args.port)]
  : PORT_RANGE;

let port;
for (const candidate of candidates) {
  try {
    port = await listen(candidate);
    break;
  } catch (err) {
    if (err.code !== 'EADDRINUSE') {
      console.error(String(err?.stack || err));
      process.exit(1);
    }
  }
}

if (port === undefined) {
  console.error(
    `pidiff: no free port in ${PORT_RANGE[0]}-${PORT_RANGE.at(-1)} — stop a review with /pidiff-stop, or pass --port`
  );
  process.exit(1);
}

const url = `http://localhost:${port}`;
console.log(`pidiff is running at ${url}`);
if (!args.noOpen) open(url).catch(() => {});
