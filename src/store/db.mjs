import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CASE_STATES, resolveProjectPath } from '../types.mjs';

const ALLOWED_UPDATE_COLUMNS = new Set([
  'state',
  'inbox_card_msg_id',
  'repo_id',
  'agy_conversation_id',
  'triage_json',
  'analysis_json',
  'payload_json',
  'source_app_link',
  'updated_at',
]);

function serializeJsonField(value) {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'string') {
    return value;
  }
  return JSON.stringify(value);
}

function safeJsonParse(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function hydrateCase(row) {
  if (!row) {
    return null;
  }
  return {
    ...row,
    triage: safeJsonParse(row.triage_json),
    analysis: safeJsonParse(row.analysis_json),
    payload: safeJsonParse(row.payload_json),
  };
}

export class CopilotDb {
  constructor(dbPath = resolveProjectPath('data', 'copilot.db')) {
    if (typeof dbPath !== 'string' || dbPath.trim() === '') {
      throw new Error('CopilotDb requires a non-empty dbPath (or ":memory:")');
    }
    const isMemory = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
    if (!isMemory) {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this._closed = false;

    if (!isMemory) {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');

    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS seen_messages (
        message_id TEXT PRIMARY KEY,
        chat_id TEXT,
        sender_id TEXT,
        received_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS cases (
        case_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        source_chat_id TEXT,
        source_msg_id TEXT,
        source_sender_open_id TEXT,
        source_app_link TEXT,
        inbox_card_msg_id TEXT,
        repo_id TEXT,
        agy_conversation_id TEXT,
        triage_json TEXT,
        analysis_json TEXT,
        payload_json TEXT,
        created_at INTEGER,
        updated_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id TEXT,
        event_type TEXT,
        detail TEXT,
        created_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_cases_chat_state
        ON cases (source_chat_id, state, updated_at);

      CREATE INDEX IF NOT EXISTS idx_audit_case
        ON audit_log (case_id, created_at);
    `);
  }

  markMessageSeen(messageId, chatId = '', senderId = '') {
    if (typeof messageId !== 'string' || messageId.trim() === '') {
      throw new Error('markMessageSeen requires a non-empty messageId');
    }
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO seen_messages (message_id, chat_id, sender_id, received_at)
      VALUES (?, ?, ?, ?)
    `);
    const result = stmt.run(messageId, chatId ?? '', senderId ?? '', Date.now());
    return result.changes > 0;
  }

  isMessageSeen(messageId) {
    if (typeof messageId !== 'string' || messageId.trim() === '') {
      return false;
    }
    const row = this.db
      .prepare('SELECT 1 AS found FROM seen_messages WHERE message_id = ? LIMIT 1')
      .get(messageId);
    return Boolean(row);
  }

  createCase(caseObj = {}) {
    const now = Date.now();
    const caseId =
      typeof caseObj.case_id === 'string' && caseObj.case_id.trim() !== ''
        ? caseObj.case_id.trim()
        : crypto.randomUUID();
    const state =
      typeof caseObj.state === 'string' && caseObj.state.trim() !== ''
        ? caseObj.state.trim()
        : CASE_STATES.COLLECTING;

    const triageJson =
      serializeJsonField(caseObj.triage_json) ??
      serializeJsonField(caseObj.triage) ??
      null;
    const analysisJson =
      serializeJsonField(caseObj.analysis_json) ??
      serializeJsonField(caseObj.analysis) ??
      null;
    const payloadJson =
      serializeJsonField(caseObj.payload_json) ??
      serializeJsonField(caseObj.payload) ??
      null;

    const createdAt =
      typeof caseObj.created_at === 'number' && Number.isFinite(caseObj.created_at)
        ? caseObj.created_at
        : now;
    const updatedAt =
      typeof caseObj.updated_at === 'number' && Number.isFinite(caseObj.updated_at)
        ? caseObj.updated_at
        : createdAt;

    const stmt = this.db.prepare(`
      INSERT INTO cases (
        case_id,
        state,
        source_chat_id,
        source_msg_id,
        source_sender_open_id,
        source_app_link,
        inbox_card_msg_id,
        repo_id,
        agy_conversation_id,
        triage_json,
        analysis_json,
        payload_json,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      caseId,
      state,
      caseObj.source_chat_id ?? null,
      caseObj.source_msg_id ?? null,
      caseObj.source_sender_open_id ?? null,
      caseObj.source_app_link ?? null,
      caseObj.inbox_card_msg_id ?? null,
      caseObj.repo_id ?? null,
      caseObj.agy_conversation_id ?? null,
      triageJson,
      analysisJson,
      payloadJson,
      createdAt,
      updatedAt,
    );

    return this.getCase(caseId);
  }

  getCase(caseId) {
    if (typeof caseId !== 'string' || caseId.trim() === '') {
      return null;
    }
    const row = this.db
      .prepare('SELECT * FROM cases WHERE case_id = ? LIMIT 1')
      .get(caseId);
    return hydrateCase(row);
  }

  findActiveCaseByChat(chatId) {
    if (typeof chatId !== 'string' || chatId.trim() === '') {
      return null;
    }
    const row = this.db
      .prepare(`
        SELECT * FROM cases
        WHERE source_chat_id = ? AND state IN (?, ?)
        ORDER BY updated_at DESC, created_at DESC, rowid DESC
        LIMIT 1
      `)
      .get(chatId, CASE_STATES.WAITING_MORE, CASE_STATES.COLLECTING);
    return hydrateCase(row);
  }

  updateCase(caseId, patch = {}) {
    if (typeof caseId !== 'string' || caseId.trim() === '') {
      return null;
    }

    const normalized = { ...patch };
    if (normalized.triage !== undefined && normalized.triage_json === undefined) {
      normalized.triage_json = normalized.triage;
    }
    if (normalized.analysis !== undefined && normalized.analysis_json === undefined) {
      normalized.analysis_json = normalized.analysis;
    }
    if (normalized.payload !== undefined && normalized.payload_json === undefined) {
      normalized.payload_json = normalized.payload;
    }

    const assignments = [];
    const values = [];

    for (const [key, rawValue] of Object.entries(normalized)) {
      if (!ALLOWED_UPDATE_COLUMNS.has(key) || rawValue === undefined) {
        continue;
      }
      if (key === 'updated_at') {
        if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
          assignments.push('updated_at = ?');
          values.push(rawValue);
        }
        continue;
      }
      if (key === 'triage_json' || key === 'analysis_json' || key === 'payload_json') {
        assignments.push(`${key} = ?`);
        values.push(serializeJsonField(rawValue));
      } else {
        assignments.push(`${key} = ?`);
        values.push(rawValue);
      }
    }

    const hasValidUpdatedAt =
      typeof normalized.updated_at === 'number' && Number.isFinite(normalized.updated_at);
    if (!hasValidUpdatedAt) {
      assignments.push('updated_at = ?');
      values.push(Date.now());
    }

    if (assignments.length === 0) {
      return this.getCase(caseId);
    }

    values.push(caseId);
    this.db
      .prepare(`UPDATE cases SET ${assignments.join(', ')} WHERE case_id = ?`)
      .run(...values);

    return this.getCase(caseId);
  }

  listRecentCases(limit = 20) {
    if (typeof limit !== 'number' || !Number.isFinite(limit)) {
      throw new RangeError('listRecentCases limit must be a finite number');
    }
    const safeLimit = Math.floor(limit);
    if (safeLimit <= 0) {
      return [];
    }
    const rows = this.db
      .prepare(`
        SELECT * FROM cases
        ORDER BY updated_at DESC, created_at DESC, rowid DESC
        LIMIT ?
      `)
      .all(safeLimit);
    return rows.map(hydrateCase);
  }

  getKv(key) {
    if (typeof key !== 'string' || key === '') {
      return null;
    }
    const row = this.db
      .prepare('SELECT value FROM kv_state WHERE key = ? LIMIT 1')
      .get(key);
    return row ? row.value : null;
  }

  setKv(key, value) {
    if (typeof key !== 'string' || key === '') {
      throw new Error('setKv requires a non-empty key');
    }
    const storedValue = value === null || value === undefined ? null : String(value);
    this.db
      .prepare(`
        INSERT INTO kv_state (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
      `)
      .run(key, storedValue, Date.now());
  }

  appendAudit(caseId, eventType, detail = '') {
    const serializedDetail =
      detail === undefined || detail === null
        ? ''
        : typeof detail === 'string'
          ? detail
          : JSON.stringify(detail);

    this.db
      .prepare(`
        INSERT INTO audit_log (case_id, event_type, detail, created_at)
        VALUES (?, ?, ?, ?)
      `)
      .run(caseId ?? null, eventType ?? '', serializedDetail, Date.now());
  }

  close() {
    if (!this._closed) {
      this._closed = true;
      this.db.close();
    }
  }
}
