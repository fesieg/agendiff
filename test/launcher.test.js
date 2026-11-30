import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { findServerFor, killByPort, pidiffBinPath } from '../extensions/pidiff/index.ts';

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// The listener must live in another process: killByPort signals the listening
// pid, which would otherwise be the test runner itself.
async function startChildListener(port, repoRoot) {
  const script = [
    "const http = require('node:http');",
    'const s = http.createServer((q, r) => {',
    "  r.setHeader('content-type', 'application/json');",
    `  r.end(JSON.stringify({ ok: true, app: 'pidiff', repoRoot: '${repoRoot}', busy: false }));`,
    '});',
    `s.listen(${port}, '127.0.0.1', () => console.log('ready'));`,
  ].join('');
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => {
      if (String(data).includes('ready')) resolve();
    });
    child.on('exit', () => reject(new Error('listener child exited before ready')));
  });
  return child;
}

const pidiffHandler = (repoRoot) => (_req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: true, app: 'pidiff', repoRoot, busy: false }));
};

test('findServerFor ignores a non-pidiff process squatting a scanned port', async () => {
  const squatter = await startServer((_req, res) => res.end('not pidiff'));
  try {
    assert.equal(await findServerFor('/tmp/some-repo', [squatter.address().port]), null);
  } finally {
    squatter.close();
  }
});

test('findServerFor matches a pidiff server by repoRoot', async () => {
  const repo = '/tmp/pidiff-launcher-repo';
  const server = await startServer(pidiffHandler(repo));
  const port = server.address().port;
  try {
    assert.equal(await findServerFor(repo, [port]), `http://localhost:${port}`);
    assert.equal(await findServerFor('/tmp/other-repo', [port]), null);
  } finally {
    server.close();
  }
});

// Regression: killing by port must hit the listener only. lsof -i:<port> also
// lists every client with an established connection to it.
test('killByPort stops the pidiff listener and reports the port free', async () => {
  const repo = '/tmp/pidiff-launcher-repo';
  const port = await freePort();
  const child = await startChildListener(port, repo);
  const url = `http://localhost:${port}`;

  try {
    assert.equal(await findServerFor(repo, [port]), url);
    assert.equal(killByPort(url), true);
    await once(child, 'exit');
    await assert.rejects(() => fetch(`${url}/healthz`, { signal: AbortSignal.timeout(1000) }));
  } finally {
    child.kill('SIGKILL');
  }
});

test('killByPort returns false when nothing is listening', async () => {
  assert.equal(killByPort(`http://localhost:${await freePort()}`), false);
});

// The extension is a thin wrapper inside the pidiff package, so the executable
// lives at <package>/bin/pidiff.js and an override must stay inside the package.
test('pidiffBinPath keeps the executable inside the pidiff package', () => {
  const here = '/srv/pi/extensions/pidiff';
  const bin = '/srv/pi/bin/pidiff.js';
  assert.equal(pidiffBinPath(undefined, here), bin);
  assert.equal(pidiffBinPath(bin, here), bin);
  assert.equal(pidiffBinPath('/tmp/evil.js', here), bin);
  assert.equal(
    pidiffBinPath('/srv/pi-evil/x.js', here),
    bin,
    'prefix collision must not count as containment'
  );
});
