import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CASE_STATES, IN_FLIGHT_CASE_STATES, resolveProjectPath } from '../types.mjs';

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

const VALID_CHECKPOINT_MODES = new Set(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE']);
const DAY_MS = 24 * 60 * 60 * 1000;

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

function buildCaseUpdateAssignments(patch = {}) {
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

  return { assignments, values };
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
    this.isMemory = isMemory;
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

    const versionRow = this.db.prepare('PRAGMA user_version').get();
    const userVersion = Number(versionRow?.user_version ?? 0);
    if (userVersion < 2) {
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_cases_inbox_card
          ON cases (inbox_card_msg_id);

        CREATE INDEX IF NOT EXISTS idx_cases_source_msg
          ON cases (source_msg_id);

        CREATE INDEX IF NOT EXISTS idx_seen_received_at
          ON seen_messages (received_at);

        CREATE INDEX IF NOT EXISTS idx_cases_state_updated
          ON cases (state, updated_at);

        PRAGMA user_version = 2;
      `);
    }

    if (userVersion < 3) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS recent_contacts (
          target_key TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          chat_id TEXT,
          user_id TEXT,
          label TEXT NOT NULL,
          department TEXT,
          hit_count INTEGER NOT NULL DEFAULT 1,
          last_used_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_recent_contacts_rank
          ON recent_contacts (last_used_at DESC, hit_count DESC);

        PRAGMA user_version = 3;
      `);
    }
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

    const { assignments, values } = buildCaseUpdateAssignments(patch);
    if (assignments.length === 0) {
      return this.getCase(caseId);
    }

    values.push(caseId);
    this.db
      .prepare(`UPDATE cases SET ${assignments.join(', ')} WHERE case_id = ?`)
      .run(...values);

    return this.getCase(caseId);
  }

  transitionCase(caseId, allowedFromStates, patch = {}) {
    if (!(Array.isArray(allowedFromStates) || allowedFromStates instanceof Set)) {
      throw new TypeError('transitionCase requires allowedFromStates to be an Array or Set');
    }
    const allowedList = [...allowedFromStates].filter(
      (s) => typeof s === 'string' && s.trim() !== '',
    );
    if (allowedList.length === 0) {
      throw new TypeError('transitionCase requires at least one allowedFromState');
    }

    if (typeof caseId !== 'string' || caseId.trim() === '') {
      return { ok: false, caseData: null };
    }

    const { assignments, values } = buildCaseUpdateAssignments(patch);
    const placeholders = allowedList.map(() => '?').join(', ');
    const result = this.db
      .prepare(
        `UPDATE cases SET ${assignments.join(', ')} WHERE case_id = ? AND state IN (${placeholders})`,
      )
      .run(...values, caseId, ...allowedList);

    return {
      ok: result.changes === 1,
      caseData: this.getCase(caseId),
    };
  }

  getCaseByInboxCardMsgId(messageId) {
    if (typeof messageId !== 'string' || messageId.trim() === '') {
      return null;
    }
    const row = this.db
      .prepare(
        'SELECT * FROM cases WHERE inbox_card_msg_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1',
      )
      .get(messageId);
    return hydrateCase(row);
  }

  getCaseBySourceMsgId(messageId) {
    if (typeof messageId !== 'string' || messageId.trim() === '') {
      return null;
    }
    const row = this.db
      .prepare(
        'SELECT * FROM cases WHERE source_msg_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1',
      )
      .get(messageId);
    return hydrateCase(row);
  }

  listInFlightCases() {
    const states = [...IN_FLIGHT_CASE_STATES];
    if (states.length === 0) {
      return [];
    }
    const placeholders = states.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`
        SELECT * FROM cases
        WHERE state IN (${placeholders})
        ORDER BY updated_at DESC, created_at DESC, rowid DESC
      `)
      .all(...states);
    return rows.map(hydrateCase);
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

  pruneExpiredData({ seenTtlDays = 30, caseTtlDays = 90, auditTtlDays = 90 } = {}) {
    for (const [name, val] of Object.entries({ seenTtlDays, caseTtlDays, auditTtlDays })) {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
        throw new RangeError(`pruneExpiredData "${name}" must be a finite non-negative number`);
      }
    }

    const now = Date.now();
    const seenCutoff = now - seenTtlDays * DAY_MS;
    const caseCutoff = now - caseTtlDays * DAY_MS;
    const auditCutoff = now - auditTtlDays * DAY_MS;

    this.db.exec('BEGIN');
    try {
      const seenRes = this.db
        .prepare('DELETE FROM seen_messages WHERE received_at < ?')
        .run(seenCutoff);
      const casesRes = this.db
        .prepare('DELETE FROM cases WHERE state IN (?, ?, ?) AND updated_at < ?')
        .run(CASE_STATES.COMPLETED, CASE_STATES.IGNORED, CASE_STATES.ERROR, caseCutoff);
      const auditRes = this.db
        .prepare('DELETE FROM audit_log WHERE created_at < ?')
        .run(auditCutoff);
      this.db.exec('COMMIT');

      return {
        seenDeleted: Number(seenRes.changes ?? 0),
        casesDeleted: Number(casesRes.changes ?? 0),
        auditDeleted: Number(auditRes.changes ?? 0),
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors
      }
      throw err;
    }
  }

  checkpoint(mode = 'PASSIVE') {
    const normalizedMode =
      typeof mode === 'string' ? mode.trim().toUpperCase() : 'PASSIVE';
    if (!VALID_CHECKPOINT_MODES.has(normalizedMode)) {
      throw new RangeError(`Invalid WAL checkpoint mode "${mode}"`);
    }
    if (this._closed || this.isMemory) {
      return null;
    }
    return this.db.prepare(`PRAGMA wal_checkpoint(${normalizedMode})`).get() ?? null;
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

  recordRecentContact({ kind = 'p2p', chatId = '', userId = '', label = '', department = '' } = {}) {
    const cleanKind = kind === 'group' ? 'group' : 'p2p';
    const cleanChatId = typeof chatId === 'string' ? chatId.trim() : String(chatId ?? '').trim();
    const cleanUserId = typeof userId === 'string' ? userId.trim() : String(userId ?? '').trim();
    const cleanDept =
      typeof department === 'string' ? department.trim() : String(department ?? '').trim();

    let targetKey = '';
    if (cleanKind === 'group' && cleanChatId) {
      targetKey = `group:${cleanChatId}`;
    } else if (cleanUserId) {
      targetKey = `p2p:${cleanUserId}`;
    } else if (cleanChatId) {
      targetKey = `p2p:${cleanChatId}`;
    } else {
      return null;
    }

    const rawLabel = typeof label === 'string' ? label.trim() : String(label ?? '').trim();
    const cleanLabel = rawLabel || cleanChatId || cleanUserId;
    const now = Date.now();

    this.db
      .prepare(`
        INSERT INTO recent_contacts (
          target_key,
          kind,
          chat_id,
          user_id,
          label,
          department,
          hit_count,
          last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(target_key) DO UPDATE SET
          kind = excluded.kind,
          chat_id = CASE WHEN excluded.chat_id != '' THEN excluded.chat_id ELSE recent_contacts.chat_id END,
          user_id = CASE WHEN excluded.user_id != '' THEN excluded.user_id ELSE recent_contacts.user_id END,
          label = excluded.label,
          department = CASE WHEN excluded.department != '' THEN excluded.department ELSE recent_contacts.department END,
          hit_count = recent_contacts.hit_count + 1,
          last_used_at = excluded.last_used_at
      `)
      .run(targetKey, cleanKind, cleanChatId, cleanUserId, cleanLabel, cleanDept, now);

    const row = this.db
      .prepare('SELECT * FROM recent_contacts WHERE target_key = ? LIMIT 1')
      .get(targetKey);
    if (!row) return null;
    return {
      targetKey: row.target_key,
      kind: row.kind,
      chatId: row.chat_id || '',
      userId: row.user_id || '',
      label: row.label,
      department: row.department || '',
      hitCount: Number(row.hit_count || 1),
      lastUsedAt: Number(row.last_used_at || now),
    };
  }

  listRecentContacts(limit = 6) {
    if (typeof limit !== 'number' || !Number.isFinite(limit)) {
      throw new RangeError('listRecentContacts limit must be a finite number');
    }
    const safeLimit = Math.min(20, Math.floor(limit));
    if (safeLimit <= 0) {
      return [];
    }

    const rows = this.db
      .prepare(`
        SELECT * FROM recent_contacts
        ORDER BY last_used_at DESC, hit_count DESC
        LIMIT 50
      `)
      .all();

    const now = Date.now();
    const scored = rows.map((row) => {
      const hitCount = Math.max(1, Number(row.hit_count || 1));
      const lastUsedAt = Number(row.last_used_at || 0);
      const ageMs = Math.max(0, now - lastUsedAt);
      const recencyWeight = Math.exp(-ageMs / (7 * DAY_MS));
      const score = (1 + Math.log1p(hitCount)) * (0.35 + 0.65 * recencyWeight);
      return {
        targetKey: row.target_key,
        kind: row.kind === 'group' ? 'group' : 'p2p',
        chatId: row.chat_id || '',
        userId: row.user_id || '',
        label: row.label || '',
        department: row.department || '',
        hitCount,
        lastUsedAt,
        _score: score,
      };
    });

    scored.sort((a, b) => {
      if (b._score !== a._score) return b._score - a._score;
      if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
      return b.hitCount - a.hitCount;
    });

    return scored.slice(0, safeLimit).map(({ _score, ...rest }) => rest);
  }

  close() {
    if (!this._closed) {
      this._closed = true;
      if (!this.isMemory) {
        try {
          this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          // Ignore checkpoint errors during close
        }
      }
      this.db.close();
    }
  }
}
