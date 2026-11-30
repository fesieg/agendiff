import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// Comments live in a global per-repo SQLite database at
// ~/.pidiff/<repo-hash>/review.db so the reviewed repo stays untouched.

const ROOT_DIR = path.join(os.homedir(), '.pidiff');

function repoHash(repoRoot) {
  return crypto.createHash('sha256').update(repoRoot).digest('hex').slice(0, 16);
}

function dbPath(repoRoot) {
  const dir = path.join(ROOT_DIR, repoHash(repoRoot));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'review.db');
}

function openDb(repoRoot) {
  const db = new DatabaseSync(dbPath(repoRoot));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      repo_root TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      branch TEXT,
      filePath TEXT,
      side TEXT,
      startLine INTEGER,
      endLine INTEGER,
      body TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT 'user',
      parentId TEXT,
      lineSnapshot TEXT,
      approved INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_comments_root ON comments (repo_root, parentId);
    CREATE TABLE IF NOT EXISTS cleared_comments (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL,
      repo_root TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      branch TEXT,
      filePath TEXT,
      side TEXT,
      startLine INTEGER,
      endLine INTEGER,
      body TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT 'user',
      parentId TEXT,
      lineSnapshot TEXT,
      approved INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}

// Missing columns decode as an open, user-authored root, which is what rows
// written before those columns existed are.
function rowToComment(row) {
  if (!row) return null;
  return {
    id: row.id,
    timestamp: row.timestamp,
    updatedAt: row.updated_at,
    status: row.status,
    branch: row.branch,
    filePath: row.filePath,
    side: row.side,
    startLine: row.startLine,
    endLine: row.endLine,
    body: row.body,
    author: row.author || 'user',
    parentId: row.parentId,
    lineSnapshot: row.lineSnapshot ? JSON.parse(row.lineSnapshot) : [],
    approved: row.approved === 1,
  };
}

// Ceilings so a pathological repo or a repeated-clear loop cannot grow the DB or
// the in-memory comment list without bound.
const MAX_COMMENTS = 5000;
const MAX_CLEARED_BACKUP = 5000;

// Column list shared by the durable cleared_comments backup path.
const COMMENT_COLS =
  'id, repo_root, timestamp, updated_at, status, branch, filePath, side, startLine, endLine, body, author, parentId, lineSnapshot, approved';

export function listComments(repoRoot, branch, { limit = MAX_COMMENTS } = {}) {
  const db = openDb(repoRoot);
  try {
    const rows = branch
      ? db
          .prepare(
            'SELECT * FROM comments WHERE repo_root = ? AND branch = ? ORDER BY timestamp ASC LIMIT ?'
          )
          .all(repoRoot, branch, limit)
      : db
          .prepare('SELECT * FROM comments WHERE repo_root = ? ORDER BY timestamp ASC LIMIT ?')
          .all(repoRoot, limit);
    return rows.map(rowToComment);
  } finally {
    db.close();
  }
}

export function addComment(repoRoot, fields) {
  const db = openDb(repoRoot);
  try {
    const now = new Date().toISOString();
    const id = crypto.randomBytes(4).toString('hex');
    const comment = {
      id,
      timestamp: now,
      updatedAt: now,
      status: 'open',
      branch: fields.branch ?? null,
      filePath: fields.filePath ?? null,
      side: fields.side ?? 'RIGHT',
      startLine: fields.startLine ?? 0,
      endLine: fields.endLine ?? 0,
      body: fields.body,
      author: fields.author ?? 'user',
      parentId: fields.parentId ?? null,
      lineSnapshot: fields.lineSnapshot ?? [],
      approved: false,
    };
    db.prepare(
      `INSERT INTO comments
        (id, repo_root, timestamp, updated_at, status, branch, filePath, side, startLine, endLine, body, author, parentId, lineSnapshot, approved)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      comment.id,
      repoRoot,
      comment.timestamp,
      comment.updatedAt,
      comment.status,
      comment.branch,
      comment.filePath,
      comment.side,
      comment.startLine,
      comment.endLine,
      comment.body,
      comment.author,
      comment.parentId,
      JSON.stringify(comment.lineSnapshot),
      0
    );
    return comment;
  } finally {
    db.close();
  }
}

export function getComment(repoRoot, id) {
  const db = openDb(repoRoot);
  try {
    const row = db.prepare('SELECT * FROM comments WHERE repo_root = ? AND id = ?').get(repoRoot, id);
    return rowToComment(row);
  } finally {
    db.close();
  }
}

export function updateComment(repoRoot, id, patch) {
  const db = openDb(repoRoot);
  try {
    // Read on the same connection rather than re-opening through getComment.
    const row = db.prepare('SELECT * FROM comments WHERE repo_root = ? AND id = ?').get(repoRoot, id);
    const current = rowToComment(row);
    if (!current) return null;
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    db.prepare(
      `UPDATE comments SET timestamp = ?, updated_at = ?, status = ?, body = ?, approved = ?
       WHERE repo_root = ? AND id = ?`
    ).run(
      next.timestamp,
      next.updatedAt,
      next.status,
      next.body,
      next.approved ? 1 : 0,
      repoRoot,
      id
    );
    return next;
  } finally {
    db.close();
  }
}

export function deleteComment(repoRoot, id) {
  const db = openDb(repoRoot);
  try {
    // Deleting a root takes its replies with it (no orphaned threads).
    const del = db
      .prepare('DELETE FROM comments WHERE repo_root = ? AND (id = ? OR parentId = ?)')
      .run(repoRoot, id, id);
    return Number(del.changes) > 0;
  } finally {
    db.close();
  }
}

export function clearComments(repoRoot, branch, { keepBackup = MAX_CLEARED_BACKUP } = {}) {
  const db = openDb(repoRoot);
  try {
    // Back up into a durable table so undo survives server restarts.
    db.prepare(
      `INSERT INTO cleared_comments (${COMMENT_COLS})
       SELECT ${COMMENT_COLS} FROM comments
       WHERE repo_root = ? AND (branch = ? OR branch IS NULL)`
    ).run(repoRoot, branch);
    // Repeated clears would otherwise append forever; keep only the newest rows.
    db.prepare(
      `DELETE FROM cleared_comments
       WHERE repo_root = ?
         AND seq NOT IN (
           SELECT seq FROM cleared_comments WHERE repo_root = ? ORDER BY seq DESC LIMIT ?
         )`
    ).run(repoRoot, repoRoot, keepBackup);
    const del = db
      .prepare(
        'DELETE FROM comments WHERE repo_root = ? AND (branch = ? OR branch IS NULL)'
      )
      .run(repoRoot, branch);
    return { cleared: Number(del.changes) };
  } finally {
    db.close();
  }
}

export function restoreCleared(repoRoot) {
  const db = openDb(repoRoot);
  try {
    const backedUp = db
      .prepare('SELECT * FROM cleared_comments WHERE repo_root = ? ORDER BY seq ASC')
      .all(repoRoot);
    if (backedUp.length === 0) return { restored: 0 };
    for (const c of backedUp) {
      db.prepare(
        `INSERT OR IGNORE INTO comments (${COMMENT_COLS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        c.id,
        c.repo_root,
        c.timestamp,
        c.updated_at,
        c.status,
        c.branch,
        c.filePath,
        c.side,
        c.startLine,
        c.endLine,
        c.body,
        c.author,
        c.parentId,
        c.lineSnapshot,
        c.approved
      );
    }
    db.prepare('DELETE FROM cleared_comments WHERE repo_root = ?').run(repoRoot);
    return { restored: backedUp.length };
  } finally {
    db.close();
  }
}
