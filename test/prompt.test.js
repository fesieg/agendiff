// Unit tests for prompt building and tagged-reply parsing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildProposePrompt, buildApplyPrompt, parseTaggedReplies } from '../src/pi/prompt.js';

const repoRoot = mkdtempSync(join(tmpdir(), 'pidiff-prompt-'));
mkdirSync(join(repoRoot, 'src'), { recursive: true });
writeFileSync(join(repoRoot, 'src/app.js'), 'line one\nline two\nline three\n');

const comment = {
  id: 'abc12345',
  filePath: 'src/app.js',
  side: 'new',
  startLine: 2,
  endLine: 2,
  body: 'rename line two',
  author: 'user',
  timestamp: new Date().toISOString(),
};

test('buildProposePrompt includes snapshot, id, and body', () => {
  const prompt = buildProposePrompt(repoRoot, 'main', [comment]);
  assert.match(prompt, /abc12345/);
  assert.match(prompt, /rename line two/);
  assert.match(prompt, /line two/, 'code snapshot context included');
});

test('buildProposePrompt omits snapshots that escape the repo root', () => {
  const outsidePath = join(repoRoot, '..', 'pidiff-outside.js');
  writeFileSync(outsidePath, 'SECRET_MARKER\n');
  const sneaky = { ...comment, filePath: '../pidiff-outside.js' };
  const prompt = buildProposePrompt(repoRoot, null, [sneaky]);
  assert.doesNotMatch(prompt, /SECRET_MARKER/, 'traversal file contents must not be quoted');
  assert.match(prompt, /could not be read/, 'snapshot falls back to the not-readable notice');
});

test('buildApplyPrompt instructs direct edits and asks for a summary', () => {
  const prompt = buildApplyPrompt(repoRoot, 'main', [{ comment, proposal: 'rename it' }]);
  assert.match(prompt, /apply/i);
  assert.match(prompt, /pidiff:summary/);
  assert.match(prompt, /rename it/);
});

test('parseTaggedReplies parses reply blocks with ids', () => {
  const text = [
    'before',
    '<!-- pidiff:reply abc12345 -->',
    'first reply body',
    '<!-- /pidiff:reply -->',
    '<!-- pidiff:reply def67890 -->',
    'second reply body',
    '<!-- /pidiff:reply -->',
  ].join('\n');
  const out = parseTaggedReplies(text, 'reply');
  assert.equal(out.length, 2);
  assert.deepEqual(
    out.map((r) => r.id),
    ['abc12345', 'def67890']
  );
  assert.match(out[0].body, /first reply body/);
});

test('parseTaggedReplies accepts id-less summary blocks (regression: summaries dropped)', () => {
  const text = '<!-- pidiff:summary -->\n- did the thing\n<!-- /pidiff:summary -->';
  const out = parseTaggedReplies(text, 'summary');
  assert.equal(out.length, 1);
  assert.equal(out[0].id, undefined);
  assert.match(out[0].body, /did the thing/);
});

test('parseTaggedReplies ignores unterminated blocks', () => {
  const text = '<!-- pidiff:reply abc -->\nno closing tag';
  assert.deepEqual(parseTaggedReplies(text, 'reply'), []);
});

test('parseTaggedReplies returns [] for unrelated tags', () => {
  const text = '<!-- pidiff:reply abc -->x<!-- /pidiff:reply -->';
  assert.deepEqual(parseTaggedReplies(text, 'summary'), []);
});
