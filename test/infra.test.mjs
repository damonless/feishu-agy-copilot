import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { loadConfig, reloadRepos } from '../src/config.mjs';
import { MessageDebouncer } from '../src/core/debouncer.mjs';
import {
  SingleFlightQueue,
  acquireSingleInstanceLock,
  parseTasklistCsvMatch,
} from '../src/core/locks.mjs';
import { CopilotDb } from '../src/store/db.mjs';
import {
  CARD_ACTIONS,
  CASE_STATES,
  IN_FLIGHT_CASE_STATES,
  INTENTS,
  TERMINAL_CASE_STATES,
  resolveProjectPath,
} from '../src/types.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-copilot-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('config', () => {
  it('loads config/repos.example.json and merges defaults for minimal configs', () => {
    const exampleCfg = loadConfig(resolveProjectPath('config', 'repos.example.json'));
    assert.ok(exampleCfg.ownerOpenId.length > 0);
    assert.ok(exampleCfg.appId.length > 0);
    assert.ok(Array.isArray(exampleCfg.repos) && exampleCfg.repos.length > 0);

    assert.equal(exampleCfg.triage.model, 'gemini-4-hydrogen-low');
    assert.equal(exampleCfg.demandWindow.mode, 'stream');
    assert.equal(exampleCfg.demandWindow.model, 'gemini-4-hydrogen-medium');
    assert.equal(exampleCfg.demandWindow.timeoutMs, 120000);
    assert.equal(exampleCfg.demandWindow.recycleAfterTurns, 10);
    assert.equal(exampleCfg.codeQa.model, 'gemini-4-hydrogen-medium');
    assert.equal(exampleCfg.codeQa.timeoutMs, 240000);
    assert.equal(exampleCfg.appSecret, '');
    assert.deepEqual(exampleCfg.ideHandoff, {
      conversationServiceUrl: '',
      csrfToken: '',
      handoffDir: '',
    });
    assert.equal(exampleCfg.repos[0].projectSubdir, '.');

    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'repos.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerOpenId: 'ou_test_owner',
        appId: 'cli_test_app',
        debounce: { textMs: 1234 },
        repos: [{ id: 'r1', path: '/tmp/r1' }],
      }),
      'utf8',
    );

    const cfg = loadConfig(cfgPath);
    assert.equal(cfg.ownerOpenId, 'ou_test_owner');
    assert.equal(cfg.appId, 'cli_test_app');
    assert.equal(cfg.debounce.textMs, 1234);
    assert.equal(cfg.debounce.mediaMs, 15000);
    assert.equal(cfg.debounce.maxWaitMs, 45000);
    assert.equal(cfg.triage.model, 'gemini-4-hydrogen-low');
    assert.equal(cfg.demandWindow.mode, 'stream');
    assert.equal(cfg.demandWindow.model, 'gemini-4-hydrogen-medium');
    assert.equal(cfg.demandWindow.timeoutMs, 120000);
    assert.equal(cfg.demandWindow.recycleAfterTurns, 10);
    assert.equal(cfg.codeQa.model, 'gemini-4-hydrogen-medium');
    assert.equal(cfg.codeQa.timeoutMs, 240000);
    assert.equal(cfg.flagPoller.enabled, false);
    assert.equal(cfg.authCheckIntervalMs, 21600000);
    assert.deepEqual(cfg.repos, [{ id: 'r1', label: 'r1', path: '/tmp/r1', hint: '', projectSubdir: '' }]);
  });

  it('validates ownerOpenId and appId and supports reloadRepos', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'repos.json');

    fs.writeFileSync(cfgPath, JSON.stringify({ ownerOpenId: '', appId: 'cli_1' }), 'utf8');
    assert.throws(() => loadConfig(cfgPath), /ownerOpenId/);

    fs.writeFileSync(cfgPath, JSON.stringify({ ownerOpenId: 'ou_1', appId: '   ' }), 'utf8');
    assert.throws(() => loadConfig(cfgPath), /appId/);

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerOpenId: 'ou_1',
        appId: 'cli_1',
        repos: [{ id: 'repo-a', label: 'Repo A', path: 'D:\\Code\\a', hint: 'Firmware' }],
      }),
      'utf8',
    );
    const repos1 = reloadRepos(cfgPath);
    assert.equal(repos1.length, 1);
    assert.equal(repos1[0].id, 'repo-a');

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerOpenId: 'ou_1',
        appId: 'cli_1',
        repos: [
          { id: 'repo-a', label: 'Repo A', path: 'D:\\Code\\a', hint: 'Firmware' },
          { id: 'repo-b', label: 'Repo B', path: 'D:\\Code\\b', hint: 'Boot' },
        ],
      }),
      'utf8',
    );
    const repos2 = reloadRepos(cfgPath);
    assert.equal(repos2.length, 2);
    assert.equal(repos2[1].id, 'repo-b');
  });

  it('sanitizes null or invalid nested config values back to defaults', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'repos.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerOpenId: 'ou_1',
        appId: 'cli_1',
        debounce: { textMs: null, mediaMs: -5, maxWaitMs: 'bad' },
        triage: { mode: '', timeoutMs: 0, recycleAfterTurns: -1 },
        demandWindow: { mode: 'bogus', model: '   ', timeoutMs: -10, recycleAfterTurns: 0 },
        codeQa: { model: '', timeoutMs: 0 },
        flagPoller: { enabled: 'yes', intervalMs: null },
      }),
      'utf8',
    );
    const cfg = loadConfig(cfgPath);
    assert.equal(cfg.debounce.textMs, 8000);
    assert.equal(cfg.debounce.mediaMs, 15000);
    assert.equal(cfg.debounce.maxWaitMs, 45000);
    assert.equal(cfg.triage.mode, 'stream');
    assert.equal(cfg.triage.model, 'gemini-4-hydrogen-low');
    assert.equal(cfg.triage.timeoutMs, 90000);
    assert.equal(cfg.triage.recycleAfterTurns, 10);
    assert.equal(cfg.demandWindow.mode, 'stream');
    assert.equal(cfg.demandWindow.model, 'gemini-4-hydrogen-medium');
    assert.equal(cfg.demandWindow.timeoutMs, 120000);
    assert.equal(cfg.demandWindow.recycleAfterTurns, 10);
    assert.equal(cfg.codeQa.model, 'gemini-4-hydrogen-medium');
    assert.equal(cfg.codeQa.timeoutMs, 240000);
    assert.equal(cfg.flagPoller.enabled, false);
    assert.equal(cfg.flagPoller.intervalMs, 60000);
    assert.equal(cfg.flagPoller.flagDebounceMs, 4000);
    assert.deepEqual(cfg.lookup, {
      pageSize: 25,
      maxPages: 3,
      maxMessages: 60,
      expandStep: 20,
      maxLookbackDays: 7,
      maxAttachmentBytes: 15728640,
    });
    assert.deepEqual(cfg.watchdog, {
      processName: 'Feishu.exe',
      pollIntervalMs: 3000,
      exitGraceMs: 120000,
      pipeName: '\\\\.\\pipe\\feishu-agy-copilot-ctl',
    });
  });

  it('rejects duplicate repo ids, validates triage.mode, handles debounce maxWaitMs < textMs, and applies env bin overrides', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'repos.json');

    // Duplicate repo.id
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerOpenId: 'ou_1',
        appId: 'cli_1',
        repos: [
          { id: 'dup', path: 'D:\\a' },
          { id: 'dup', path: 'D:\\b' },
        ],
      }),
      'utf8',
    );
    assert.throws(() => loadConfig(cfgPath), /duplicate repo id "dup"/);
    assert.throws(() => reloadRepos(cfgPath), /duplicate repo id "dup"/);

    // triage.mode validation, debounce clamping, lookup/watchdog/flagDebounceMs, bin overrides
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerOpenId: 'ou_1',
        appId: 'cli_1',
        agyBin: 'C:\\custom\\agy.exe',
        larkCliBin: 'C:\\custom\\lark-cli.exe',
        flagPoller: { flagDebounceMs: 0 },
        debounce: { textMs: 12000, mediaMs: 15000, maxWaitMs: 5000 },
        triage: { mode: 'oneshot' },
        lookup: { pageSize: 10, maxPages: 5, maxAttachmentBytes: 1024 },
        watchdog: { exitGraceMs: 0, pollIntervalMs: 1500 },
      }),
      'utf8',
    );

    const prevAgy = process.env.AGY_BIN;
    const prevLark = process.env.LARK_CLI_BIN;
    try {
      delete process.env.AGY_BIN;
      delete process.env.LARK_CLI_BIN;
      const cfg1 = loadConfig(cfgPath);
      assert.equal(cfg1.agyBin, 'C:\\custom\\agy.exe');
      assert.equal(cfg1.larkCliBin, 'C:\\custom\\lark-cli.exe');
      assert.equal(cfg1.triage.mode, 'oneshot');
      assert.equal(cfg1.flagPoller.flagDebounceMs, 0);
      assert.equal(cfg1.debounce.maxWaitMs, 12000);
      assert.equal(cfg1.lookup.pageSize, 10);
      assert.equal(cfg1.lookup.maxPages, 5);
      assert.equal(cfg1.lookup.maxAttachmentBytes, 1024);
      assert.equal(cfg1.watchdog.exitGraceMs, 0);
      assert.equal(cfg1.watchdog.pollIntervalMs, 1500);

      process.env.AGY_BIN = 'D:\\env\\agy.exe';
      process.env.LARK_CLI_BIN = 'D:\\env\\lark.exe';
      const cfg2 = loadConfig(cfgPath);
      assert.equal(cfg2.agyBin, 'D:\\env\\agy.exe');
      assert.equal(cfg2.larkCliBin, 'D:\\env\\lark.exe');
    } finally {
      if (prevAgy === undefined) delete process.env.AGY_BIN;
      else process.env.AGY_BIN = prevAgy;
      if (prevLark === undefined) delete process.env.LARK_CLI_BIN;
      else process.env.LARK_CLI_BIN = prevLark;
    }

    // Invalid triage.mode falls back to 'stream'
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerOpenId: 'ou_1',
        appId: 'cli_1',
        triage: { mode: 'invalid-mode' },
      }),
      'utf8',
    );
    assert.equal(loadConfig(cfgPath).triage.mode, 'stream');
  });

  it('supports custom demandWindow config override and rejects invalid values', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'repos.json');

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerOpenId: 'ou_1',
        appId: 'cli_1',
        demandWindow: {
          mode: ' oneshot ',
          model: '  custom-dw-model  ',
          timeoutMs: 45000,
          recycleAfterTurns: 5,
        },
      }),
      'utf8',
    );
    const customCfg = loadConfig(cfgPath);
    assert.equal(customCfg.demandWindow.mode, 'oneshot');
    assert.equal(customCfg.demandWindow.model, 'custom-dw-model');
    assert.equal(customCfg.demandWindow.timeoutMs, 45000);
    assert.equal(customCfg.demandWindow.recycleAfterTurns, 5);

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerOpenId: 'ou_1',
        appId: 'cli_1',
        demandWindow: { mode: 'invalid', model: null, timeoutMs: 'fast', recycleAfterTurns: 1.5 },
      }),
      'utf8',
    );
    const fallbackCfg = loadConfig(cfgPath);
    assert.equal(fallbackCfg.demandWindow.mode, 'stream');
    assert.equal(fallbackCfg.demandWindow.model, 'gemini-4-hydrogen-medium');
    assert.equal(fallbackCfg.demandWindow.timeoutMs, 120000);
    assert.equal(fallbackCfg.demandWindow.recycleAfterTurns, 10);
  });

  it('parses appSecret (env override), ideHandoff, and validates repo projectSubdir', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'repos.json');

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerOpenId: 'ou_1',
        appId: 'cli_1',
        appSecret: '  cfg_secret_value  ',
        ideHandoff: {
          conversationServiceUrl: ' http://127.0.0.1:42000 ',
          csrfToken: ' tok_123 ',
          handoffDir: ' C:\\handoff ',
        },
        repos: [
          { id: 'r1', path: 'D:\\Code\\r1', projectSubdir: '  INV3K_5K_VMH  ' },
          { id: 'r2', path: 'D:\\Code\\r2', projectSubdir: '.' },
        ],
      }),
      'utf8',
    );

    const prevSecret = process.env.FEISHU_APP_SECRET;
    try {
      delete process.env.FEISHU_APP_SECRET;
      const cfg1 = loadConfig(cfgPath);
      assert.equal(cfg1.appSecret, 'cfg_secret_value');
      assert.deepEqual(cfg1.ideHandoff, {
        conversationServiceUrl: 'http://127.0.0.1:42000',
        csrfToken: 'tok_123',
        handoffDir: 'C:\\handoff',
      });
      assert.equal(cfg1.repos[0].projectSubdir, 'INV3K_5K_VMH');
      assert.equal(cfg1.repos[1].projectSubdir, '.');

      process.env.FEISHU_APP_SECRET = '  env_secret_override  ';
      const cfg2 = loadConfig(cfgPath);
      assert.equal(cfg2.appSecret, 'env_secret_override');
    } finally {
      if (prevSecret === undefined) delete process.env.FEISHU_APP_SECRET;
      else process.env.FEISHU_APP_SECRET = prevSecret;
    }

    for (const badSubdir of ['/etc/passwd', 'C:\\abs', 'C:drive-rel', '../escape', 'a/../b', 'bad\nline', 123]) {
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          ownerOpenId: 'ou_1',
          appId: 'cli_1',
          repos: [{ id: 'bad', path: 'D:\\Code\\r1', projectSubdir: badSubdir }],
        }),
        'utf8',
      );
      assert.throws(() => loadConfig(cfgPath), /projectSubdir/);
    }
  });
});

describe('schemas and types contracts', () => {
  it('validates schemas/demand-window.schema.json, schemas/code-qa.schema.json, and src/types.mjs', () => {
    const dwSchema = JSON.parse(
      fs.readFileSync(resolveProjectPath('schemas', 'demand-window.schema.json'), 'utf8'),
    );
    assert.equal(dwSchema.type, 'object');
    assert.deepEqual(dwSchema.properties.decision.enum, [
      'READY_CODE_QA',
      'READY_TASK',
      'NEED_CLARIFICATION',
      'NEED_MORE_HISTORY',
      'NO_ACTIVE_DEMAND',
    ]);
    assert.deepEqual(dwSchema.properties.confidence.enum, ['HIGH', 'MID', 'LOW']);
    assert.deepEqual(dwSchema.properties.task_draft.required, ['summary', 'description', 'due_iso']);
    assert.equal(dwSchema.properties.branch_hints.type, 'array');
    assert.ok(dwSchema.required.includes('branch_hints'));
    assert.equal(dwSchema.required.length, 13);

    const triageSchema = JSON.parse(
      fs.readFileSync(resolveProjectPath('schemas', 'triage.schema.json'), 'utf8'),
    );
    assert.equal(triageSchema.type, 'object');
    assert.equal(triageSchema.properties.recommended_repo_ids.type, 'array');
    assert.equal(triageSchema.properties.recommendation_reason.type, 'string');
    assert.equal(triageSchema.properties.branch_hints.type, 'array');
    for (const field of ['recommended_repo_ids', 'recommendation_reason', 'branch_hints']) {
      assert.ok(triageSchema.required.includes(field));
    }

    const qaSchema = JSON.parse(
      fs.readFileSync(resolveProjectPath('schemas', 'code-qa.schema.json'), 'utf8'),
    );
    assert.deepEqual(qaSchema.properties.confidence.enum, ['HIGH', 'MID', 'LOW']);
    assert.equal(qaSchema.properties.checked_macros.type, 'array');
    assert.deepEqual(qaSchema.required, [
      'internal_analysis',
      'evidence_files',
      'external_reply_draft',
      'needs_more_info',
      'followup_questions',
    ]);

    assert.equal(CASE_STATES.PENDING_TARGET_PICK, 'PENDING_TARGET_PICK');
    assert.equal(CASE_STATES.PENDING_APPROVAL, 'PENDING_APPROVAL');
    assert.equal(TERMINAL_CASE_STATES.has(CASE_STATES.COMPLETED), true);
    assert.equal(TERMINAL_CASE_STATES.has(CASE_STATES.IGNORED), true);
    assert.equal(IN_FLIGHT_CASE_STATES.has(CASE_STATES.ENRICHING), true);
    assert.equal(IN_FLIGHT_CASE_STATES.has(CASE_STATES.TRIAGING), true);
    assert.equal(IN_FLIGHT_CASE_STATES.has(CASE_STATES.ANALYZING_CODE), true);
    assert.equal(INTENTS.NEED_MORE_HISTORY, 'NEED_MORE_HISTORY');
    assert.equal(INTENTS.NO_ACTIVE_DEMAND, 'NO_ACTIVE_DEMAND');
    assert.equal(CARD_ACTIONS.PICK_LOOKUP_TARGET, 'pick_lookup_target');
    assert.equal(CARD_ACTIONS.APPROVE_RECOMMENDED_REPO, 'approve_recommended_repo');
    assert.equal(CARD_ACTIONS.LOAD_MORE_HISTORY, 'load_more_history');
    assert.equal(CARD_ACTIONS.CONVERT_TO_TASK, 'convert_to_task');
    assert.equal(CARD_ACTIONS.CONVERT_TO_CODE_QA, 'convert_to_code_qa');
    assert.equal(CARD_ACTIONS.RECHECK_AUTH, 'recheck_auth');
  });
});

describe('CopilotDb', () => {
  it('tracks seen messages idempotently', () => {
    const db = new CopilotDb(':memory:');
    try {
      assert.equal(db.isMessageSeen('om_1'), false);
      assert.equal(db.markMessageSeen('om_1', 'oc_1', 'ou_1'), true);
      assert.equal(db.isMessageSeen('om_1'), true);
      // Duplicate mark should not throw and should report false (no new insert)
      assert.equal(db.markMessageSeen('om_1', 'oc_1', 'ou_1'), false);
    } finally {
      db.close();
    }
  });

  it('creates, gets, updates, lists cases, and finds active case by chat', () => {
    const db = new CopilotDb(':memory:');
    try {
      const created = db.createCase({
        case_id: 'case_1',
        state: CASE_STATES.COLLECTING,
        source_chat_id: 'oc_chat_1',
        source_msg_id: 'om_100',
        source_sender_open_id: 'ou_sender',
        triage: { intent: 'WAIT_MORE', confidence: 0.7 },
        payload: { texts: ['hello'] },
        created_at: 1000,
        updated_at: 1000,
      });

      assert.equal(created.case_id, 'case_1');
      assert.equal(created.state, CASE_STATES.COLLECTING);
      assert.deepEqual(created.triage, { intent: 'WAIT_MORE', confidence: 0.7 });
      assert.deepEqual(created.payload, { texts: ['hello'] });
      assert.equal(created.analysis, null);

      const found1 = db.findActiveCaseByChat('oc_chat_1');
      assert.equal(found1?.case_id, 'case_1');

      // Newer WAITING_MORE case in same chat should take precedence
      db.createCase({
        case_id: 'case_2',
        state: CASE_STATES.WAITING_MORE,
        source_chat_id: 'oc_chat_1',
        created_at: 2000,
        updated_at: 2000,
      });
      // Completed case even newer should NOT be returned by findActiveCaseByChat
      db.createCase({
        case_id: 'case_3',
        state: CASE_STATES.COMPLETED,
        source_chat_id: 'oc_chat_1',
        created_at: 3000,
        updated_at: 3000,
      });

      const active = db.findActiveCaseByChat('oc_chat_1');
      assert.equal(active?.case_id, 'case_2');
      assert.equal(db.findActiveCaseByChat('oc_missing'), null);

      const updated = db.updateCase('case_1', {
        state: CASE_STATES.PENDING_REPLY_REVIEW,
        repo_id: 'vmhct6ku',
        inbox_card_msg_id: 'om_card_1',
        agy_conversation_id: 'conv_1',
        source_app_link: 'https://applink.feishu.cn/x',
        analysis_json: { summary: 'Root cause found' },
        // Immutable column should be ignored
        source_chat_id: 'oc_hijacked',
      });

      assert.equal(updated.state, CASE_STATES.PENDING_REPLY_REVIEW);
      assert.equal(updated.repo_id, 'vmhct6ku');
      assert.equal(updated.inbox_card_msg_id, 'om_card_1');
      assert.equal(updated.agy_conversation_id, 'conv_1');
      assert.equal(updated.source_app_link, 'https://applink.feishu.cn/x');
      assert.deepEqual(updated.analysis, { summary: 'Root cause found' });
      assert.equal(updated.source_chat_id, 'oc_chat_1');

      const recent = db.listRecentCases(2);
      assert.equal(recent.length, 2);
      assert.deepEqual(db.listRecentCases(0), []);
      assert.deepEqual(db.listRecentCases(-5), []);
      assert.throws(() => db.listRecentCases(Number.NaN), RangeError);
      assert.equal(db.getCase('missing_case'), null);

      const updatedWithNullTs = db.updateCase('case_1', { state: CASE_STATES.COMPLETED, updated_at: null });
      assert.equal(typeof updatedWithNullTs.updated_at, 'number');
      assert.ok(updatedWithNullTs.updated_at > 0);

      db.appendAudit('case_1', 'STATE_CHANGE', { from: 'COLLECTING', to: 'PENDING_REPLY_REVIEW' });
      const auditRows = db.db.prepare('SELECT * FROM audit_log WHERE case_id = ?').all('case_1');
      assert.equal(auditRows.length, 1);
      assert.equal(auditRows[0].event_type, 'STATE_CHANGE');
      assert.deepEqual(JSON.parse(auditRows[0].detail), {
        from: 'COLLECTING',
        to: 'PENDING_REPLY_REVIEW',
      });
    } finally {
      db.close();
    }
  });

  it('stores and retrieves kv pairs, rejects empty dbPath, and enables WAL mode for file-backed DB', () => {
    assert.throws(() => new CopilotDb(''), /non-empty dbPath/);

    const db = new CopilotDb(':memory:');
    try {
      assert.equal(db.getKv('flag_cursor'), null);
      db.setKv('flag_cursor', '2026-11-24T00:00:00Z');
      assert.equal(db.getKv('flag_cursor'), '2026-11-24T00:00:00Z');
      db.setKv('flag_cursor', '2026-11-24T01:00:00Z');
      assert.equal(db.getKv('flag_cursor'), '2026-11-24T01:00:00Z');
    } finally {
      db.close();
    }

    const dir = makeTempDir();
    const fileDbPath = path.join(dir, 'nested', 'copilot.db');
    const fileDb = new CopilotDb(fileDbPath);
    try {
      const modeRow = fileDb.db.prepare('PRAGMA journal_mode').get();
      assert.equal(modeRow.journal_mode, 'wal');
      const versionRow = fileDb.db.prepare('PRAGMA user_version').get();
      assert.equal(versionRow.user_version, 3);

      const indexes = fileDb.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map((r) => r.name);
      assert.ok(indexes.includes('idx_cases_inbox_card'));
      assert.ok(indexes.includes('idx_cases_source_msg'));
      assert.ok(indexes.includes('idx_seen_received_at'));
      assert.ok(indexes.includes('idx_cases_state_updated'));
      assert.ok(indexes.includes('idx_recent_contacts_rank'));

      fileDb.setKv('k', 'v');
      assert.equal(fileDb.getKv('k'), 'v');
      assert.equal(fs.existsSync(fileDbPath), true);

      const cp = fileDb.checkpoint('PASSIVE');
      assert.ok(cp !== null && typeof cp === 'object');
      assert.throws(() => fileDb.checkpoint('BOGUS'), RangeError);
    } finally {
      fileDb.close();
      fileDb.close(); // idempotent close
    }
  });

  it('supports transitionCase, lookup helpers, listInFlightCases, and pruneExpiredData', () => {
    const db = new CopilotDb(':memory:');
    try {
      assert.equal(db.checkpoint('PASSIVE'), null);

      db.createCase({
        case_id: 'c_inflight',
        state: CASE_STATES.ANALYZING_CODE,
        source_msg_id: 'om_src_1',
        inbox_card_msg_id: 'om_card_1',
      });
      db.createCase({
        case_id: 'c_pending',
        state: CASE_STATES.PENDING_APPROVAL,
        source_msg_id: 'om_src_2',
        inbox_card_msg_id: 'om_card_2',
      });

      assert.throws(() => db.transitionCase('c_pending', []), TypeError);
      assert.throws(() => db.transitionCase('c_pending', new Set()), TypeError);
      assert.throws(() => db.transitionCase('c_pending', 'COLLECTING'), TypeError);

      // Mismatched expected state fails atomically
      const failRes = db.transitionCase('c_pending', [CASE_STATES.COLLECTING], {
        state: CASE_STATES.COMPLETED,
      });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.caseData.state, CASE_STATES.PENDING_APPROVAL);

      // Matching state via Set succeeds atomically
      const okRes = db.transitionCase(
        'c_pending',
        new Set([CASE_STATES.PENDING_APPROVAL, CASE_STATES.PENDING_REPO_SELECT]),
        { state: CASE_STATES.ANALYZING_CODE, repo_id: 'repo_x' },
      );
      assert.equal(okRes.ok, true);
      assert.equal(okRes.caseData.state, CASE_STATES.ANALYZING_CODE);
      assert.equal(okRes.caseData.repo_id, 'repo_x');

      // Lookup helpers
      assert.equal(db.getCaseByInboxCardMsgId('om_card_1')?.case_id, 'c_inflight');
      assert.equal(db.getCaseByInboxCardMsgId('om_missing'), null);
      assert.equal(db.getCaseBySourceMsgId('om_src_2')?.case_id, 'c_pending');
      assert.equal(db.getCaseBySourceMsgId(''), null);

      const inFlight = db.listInFlightCases();
      assert.deepEqual(
        inFlight.map((c) => c.case_id).sort(),
        ['c_inflight', 'c_pending'],
      );

      // Prune expired data: only terminal cases older than TTL deleted
      const oldTs = Date.now() - 100 * 24 * 60 * 60 * 1000;
      const recentTs = Date.now() - 1 * 24 * 60 * 60 * 1000;
      db.createCase({
        case_id: 'c_old_completed',
        state: CASE_STATES.COMPLETED,
        created_at: oldTs,
        updated_at: oldTs,
      });
      db.createCase({
        case_id: 'c_old_ignored',
        state: CASE_STATES.IGNORED,
        created_at: oldTs,
        updated_at: oldTs,
      });
      db.createCase({
        case_id: 'c_old_error',
        state: CASE_STATES.ERROR,
        created_at: oldTs,
        updated_at: oldTs,
      });
      db.createCase({
        case_id: 'c_old_active',
        state: CASE_STATES.WAITING_MORE,
        created_at: oldTs,
        updated_at: oldTs,
      });
      db.createCase({
        case_id: 'c_recent_completed',
        state: CASE_STATES.COMPLETED,
        created_at: recentTs,
        updated_at: recentTs,
      });

      db.db
        .prepare('INSERT INTO seen_messages (message_id, chat_id, sender_id, received_at) VALUES (?, ?, ?, ?)')
        .run('om_old', 'oc_1', 'ou_1', oldTs);
      db.db
        .prepare('INSERT INTO seen_messages (message_id, chat_id, sender_id, received_at) VALUES (?, ?, ?, ?)')
        .run('om_new', 'oc_1', 'ou_1', recentTs);
      db.db
        .prepare('INSERT INTO audit_log (case_id, event_type, detail, created_at) VALUES (?, ?, ?, ?)')
        .run('c_old_completed', 'OLD', '{}', oldTs);
      db.db
        .prepare('INSERT INTO audit_log (case_id, event_type, detail, created_at) VALUES (?, ?, ?, ?)')
        .run('c_recent_completed', 'NEW', '{}', recentTs);

      const pruned = db.pruneExpiredData({ seenTtlDays: 30, caseTtlDays: 90, auditTtlDays: 90 });
      assert.equal(pruned.seenDeleted, 1);
      assert.equal(pruned.casesDeleted, 3);
      assert.equal(pruned.auditDeleted, 1);

      assert.equal(db.isMessageSeen('om_old'), false);
      assert.equal(db.isMessageSeen('om_new'), true);
      assert.equal(db.getCase('c_old_completed'), null);
      assert.equal(db.getCase('c_old_ignored'), null);
      assert.equal(db.getCase('c_old_error'), null);
      assert.ok(db.getCase('c_old_active') !== null);
      assert.ok(db.getCase('c_recent_completed') !== null);
    } finally {
      db.close();
    }
  });

  it('records and ranks recent/frequent contacts in SQLite without storing repo preferences', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'cfg.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerOpenId: 'ou_owner',
        appId: 'cli_app',
        directChat: {
          mode: 'invalid',
          model: 'custom-low',
          timeoutMs: -1,
          maxTurns: 12,
          idleTimeoutMs: 600000,
          thinkingEmoji: '',
        },
        repos: [],
      }),
      'utf8'
    );
    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.directChat.mode, 'stream');
    assert.equal(loaded.directChat.model, 'custom-low');
    assert.equal(loaded.directChat.timeoutMs, 60000);
    assert.equal(loaded.directChat.maxTurns, 12);
    assert.equal(loaded.directChat.idleTimeoutMs, 600000);
    assert.equal(loaded.directChat.thinkingEmoji, '');

    const db = new CopilotDb(':memory:');
    try {
      assert.equal(db.recordRecentContact({}), null);
      assert.deepEqual(db.listRecentContacts(6), []);
      assert.throws(() => db.listRecentContacts(Number.NaN), RangeError);

      const c1 = db.recordRecentContact({
        kind: 'p2p',
        chatId: 'oc_p2p_1',
        userId: 'ou_u1',
        label: '张三',
        department: '固件组',
      });
      assert.equal(c1.targetKey, 'p2p:ou_u1');
      assert.equal(c1.hitCount, 1);

      // Repeated lookups increment hitCount and preserve department if omitted
      db.recordRecentContact({ kind: 'p2p', chatId: 'oc_p2p_1', userId: 'ou_u1', label: '张三' });
      const c1Again = db.recordRecentContact({
        kind: 'p2p',
        chatId: 'oc_p2p_1',
        userId: 'ou_u1',
        label: '张三',
      });
      assert.equal(c1Again.hitCount, 3);
      assert.equal(c1Again.department, '固件组');

      db.recordRecentContact({
        kind: 'group',
        chatId: 'oc_grp_1',
        label: '技术支持群',
      });

      const list = db.listRecentContacts(6);
      assert.equal(list.length, 2);
      assert.equal(list[0].targetKey, 'p2p:ou_u1');
      assert.equal(list[0].hitCount, 3);
      assert.equal(list[1].targetKey, 'group:oc_grp_1');
      assert.equal(list[1].kind, 'group');
      assert.equal('repoId' in list[0], false);
      assert.equal('preferredRepoId' in list[0], false);
    } finally {
      db.close();
    }
  });
});

describe('acquireSingleInstanceLock', () => {
  it('acquires lock, rejects second concurrent acquire, and recovers from stale/corrupt lock', () => {
    const dir = makeTempDir();
    const lockPath = path.join(dir, 'sub', 'copilot.lock');

    const lock1 = acquireSingleInstanceLock(lockPath);
    assert.equal(fs.existsSync(lockPath), true);

    assert.throws(
      () => acquireSingleInstanceLock(lockPath),
      /Another feishu-agy-copilot instance is already running/,
    );

    lock1.release();
    lock1.release(); // idempotent
    assert.equal(fs.existsSync(lockPath), false);

    // Simulate stale PID
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, startedAt: 0 }), 'utf8');
    const lock2 = acquireSingleInstanceLock(lockPath);
    const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(data.pid, process.pid);
    lock2.release();
    assert.equal(fs.existsSync(lockPath), false);

    // Simulate corrupt lockfile
    fs.writeFileSync(lockPath, '{not valid json', 'utf8');
    const lock3 = acquireSingleInstanceLock(lockPath);
    const lock3Data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(lock3Data.pid, process.pid);
    assert.ok(typeof lock3Data.instanceId === 'string' && lock3Data.instanceId.length > 0);
    assert.equal(lock3Data.execName, path.basename(process.execPath));

    // release() checks both pid and instanceId; if instanceId changed, release does not unlink
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, instanceId: 'different-instance-id', startedAt: Date.now() }),
      'utf8',
    );
    lock3.release();
    assert.equal(fs.existsSync(lockPath), true);
    fs.unlinkSync(lockPath);

    // Custom isPidAliveFn overrides PID liveness check deterministically
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 424242, instanceId: 'stale-inst', startedAt: Date.now() }),
      'utf8',
    );
    assert.throws(
      () => acquireSingleInstanceLock(lockPath, { isPidAliveFn: () => true }),
      /Another feishu-agy-copilot instance is already running/,
    );
    const lock4 = acquireSingleInstanceLock(lockPath, { isPidAliveFn: () => false });
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).instanceId, lock4.instanceId);
    lock4.release();
  });

  it('blocks when a live child process holds the lock and recovers across concurrent stale contenders', async () => {
    const dir = makeTempDir();
    const lockPath = path.join(dir, 'copilot.lock');
    const locksModuleUrl = new URL('../src/core/locks.mjs', import.meta.url).href;

    // 1. Live child holds lock
    const holderScript = [
      `import { acquireSingleInstanceLock } from ${JSON.stringify(locksModuleUrl)};`,
      `const lock = acquireSingleInstanceLock(${JSON.stringify(lockPath)});`,
      `process.stdout.write('LOCKED:' + process.pid + '\\n');`,
      `setTimeout(() => { lock.release(); process.exit(0); }, 5000);`,
    ].join('\n');

    const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await new Promise((resolve, reject) => {
      holder.stdout.on('data', (chunk) => {
        if (chunk.toString().includes('LOCKED:')) {
          resolve();
        }
      });
      holder.stderr.on('data', (chunk) => reject(new Error(chunk.toString())));
      holder.on('exit', (code) => reject(new Error(`Holder exited early with code ${code}`)));
    });

    assert.throws(
      () => acquireSingleInstanceLock(lockPath),
      /Another feishu-agy-copilot instance is already running/,
    );

    holder.kill();
    await new Promise((resolve) => holder.on('exit', resolve));

    // 2. Concurrent processes racing to recover stale lock -> strictly 1 winner while lock is held
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, startedAt: 0 }), 'utf8');
    const contenderScript = [
      `import { acquireSingleInstanceLock } from ${JSON.stringify(locksModuleUrl)};`,
      `try {`,
      `  const lock = acquireSingleInstanceLock(${JSON.stringify(lockPath)});`,
      `  process.stdout.write('WON\\n');`,
      `  let released = false;`,
      `  const finish = () => {`,
      `    if (released) return;`,
      `    released = true;`,
      `    lock.release();`,
      `    process.exit(0);`,
      `  };`,
      `  const safetyTimer = setTimeout(finish, 15000);`,
      `  process.stdin.resume();`,
      `  process.stdin.on('end', () => { clearTimeout(safetyTimer); finish(); });`,
      `  process.stdin.on('close', () => { clearTimeout(safetyTimer); finish(); });`,
      `} catch (err) {`,
      `  process.stderr.write((err?.message || String(err)) + '\\n');`,
      `  process.exit(1);`,
      `}`,
    ].join('\n');

    const contenders = Array.from({ length: 4 }, () =>
      spawn(process.execPath, ['--input-type=module', '-e', contenderScript], {
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );

    try {
      const outcomes = await Promise.all(
        contenders.map(
          (child) =>
            new Promise((resolve, reject) => {
              let stdout = '';
              let stderr = '';
              let settled = false;
              const settle = (outcome) => {
                if (settled) return;
                settled = true;
                resolve(outcome);
              };
              child.stdout.on('data', (chunk) => {
                stdout += chunk.toString();
                if (stdout.includes('WON')) {
                  settle({ status: 'won', child });
                }
              });
              child.stderr.on('data', (chunk) => {
                stderr += chunk.toString();
              });
              child.on('error', (err) => {
                if (!settled) {
                  settled = true;
                  reject(err);
                }
              });
              child.on('exit', (code) => {
                settle({ status: 'exited', code, stderr, child });
              });
            }),
        ),
      );

      const winners = outcomes.filter((o) => o.status === 'won');
      const losers = outcomes.filter((o) => o.status === 'exited');
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 3);
      for (const loser of losers) {
        assert.equal(loser.code, 1, `Expected losing contender exit code 1, stderr=${loser.stderr}`);
        assert.match(
          loser.stderr,
          /Another feishu-agy-copilot instance is already running/,
          `Expected losing contender to fail with live-lock error, stderr=${loser.stderr}`,
        );
      }

      // While the sole winner still holds the lock, another acquisition must be rejected
      assert.throws(
        () => acquireSingleInstanceLock(lockPath),
        /Another feishu-agy-copilot instance is already running/,
      );

      // Signal the sole winner to release the lock and verify clean removal
      const winnerChild = winners[0].child;
      const winnerExitPromise = new Promise((resolve) => {
        if (winnerChild.exitCode !== null) {
          resolve(winnerChild.exitCode);
          return;
        }
        winnerChild.once('exit', (code) => resolve(code));
      });
      winnerChild.stdin.end();
      const winnerCode = await winnerExitPromise;
      assert.equal(winnerCode, 0);
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      for (const child of contenders) {
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        if (child.exitCode === null) {
          try {
            child.kill();
          } catch {
            // ignore
          }
        }
      }
    }
  });

  it('parseTasklistCsvMatch handles CSV matches, mismatches, English INFO, and Chinese GBK non-CSV output', () => {
    assert.equal(
      parseTasklistCsvMatch('"node.exe","12296","Console","1","57,952 K"\r\n', 12296, 'node.exe'),
      true,
    );
    assert.equal(
      parseTasklistCsvMatch('"NODE.EXE","12296","Console","1","57,952 K"', 12296, 'node.exe'),
      true,
    );
    assert.equal(
      parseTasklistCsvMatch('"System","4","Services","0","2,972 K"', 4, 'node.exe'),
      false,
    );
    assert.equal(
      parseTasklistCsvMatch('"node.exe","9999","Console","1","57,952 K"', 12296, 'node.exe'),
      false,
    );
    assert.equal(
      parseTasklistCsvMatch(
        'INFO: No tasks are running which match the specified criteria.\r\n',
        99999999,
        'node.exe',
      ),
      false,
    );
    // Exact GBK bytes emitted by Chinese Windows tasklist when decoded under utf8
    const gbkDecodedAsUtf8 = Buffer.from(
      'd0c5cfa23a20c3bbd3d0d4cbd0d0b5c4c8cecef1c6a5c5e4d6b8b6a8b1ead7bca1a30d0a',
      'hex',
    ).toString('utf8');
    assert.equal(parseTasklistCsvMatch(gbkDecodedAsUtf8, 99999999, 'node.exe'), false);
    assert.equal(
      parseTasklistCsvMatch('信息: 没有运行的任务匹配指定标准。', 99999999, 'node.exe'),
      false,
    );
    assert.equal(parseTasklistCsvMatch('', 99999999, 'node.exe'), false);
  });

  it('survives transient EBUSY/EPERM lock reads and unlinks without unlinking live locks or leaking on release', () => {
    const dir = makeTempDir();
    const lockPath = path.join(dir, 'copilot.lock');
    const livePayload = JSON.stringify({
      pid: process.pid,
      instanceId: 'live-owner',
      execName: path.basename(process.execPath),
      startedAt: Date.now(),
    });
    fs.writeFileSync(lockPath, livePayload, 'utf8');

    // 1. Two transient EBUSY errors on readFileSync must NOT unlink live lockfile; third read detects live owner
    let busyReadsRemaining = 2;
    let unlinkedTarget = false;
    const busyReadFs = {
      mkdirSync: fs.mkdirSync.bind(fs),
      writeFileSync: fs.writeFileSync.bind(fs),
      linkSync: fs.linkSync.bind(fs),
      readFileSync(p, enc) {
        if (p === lockPath && busyReadsRemaining > 0) {
          busyReadsRemaining -= 1;
          const err = new Error('resource busy');
          err.code = 'EBUSY';
          throw err;
        }
        return fs.readFileSync(p, enc);
      },
      unlinkSync(p) {
        if (p === lockPath) {
          unlinkedTarget = true;
        }
        return fs.unlinkSync(p);
      },
    };

    assert.throws(
      () => acquireSingleInstanceLock(lockPath, { fsOps: busyReadFs, isPidAliveFn: () => true, retryDelayMs: 5 }),
      /Another feishu-agy-copilot instance is already running/,
    );
    assert.equal(unlinkedTarget, false, 'Transient EBUSY must never unlink an active lockfile');
    assert.equal(fs.readFileSync(lockPath, 'utf8'), livePayload);
    fs.unlinkSync(lockPath);

    // 2. Transient EPERM on writeAtomicLockFile (DELETE_PENDING) + transient EBUSY on release() read/unlink
    let pendingDeleteFails = 1;
    let releaseReadFails = 1;
    let releaseUnlinkFails = 1;
    const flakyFs = {
      mkdirSync: fs.mkdirSync.bind(fs),
      readFileSync(p, enc) {
        if (p === lockPath && releaseReadFails > 0) {
          releaseReadFails -= 1;
          const err = new Error('busy during release read');
          err.code = 'EBUSY';
          throw err;
        }
        return fs.readFileSync(p, enc);
      },
      writeFileSync(p, data, opts) {
        if (p === lockPath && pendingDeleteFails > 0) {
          pendingDeleteFails -= 1;
          const err = new Error('delete pending');
          err.code = 'EPERM';
          throw err;
        }
        return fs.writeFileSync(p, data, opts);
      },
      linkSync(src, dst) {
        if (dst === lockPath && pendingDeleteFails > 0) {
          const err = new Error('delete pending link');
          err.code = 'EPERM';
          throw err;
        }
        return fs.linkSync(src, dst);
      },
      unlinkSync(p) {
        if (p === lockPath && releaseUnlinkFails > 0) {
          releaseUnlinkFails -= 1;
          const err = new Error('busy during release unlink');
          err.code = 'EACCES';
          throw err;
        }
        return fs.unlinkSync(p);
      },
    };

    const lock = acquireSingleInstanceLock(lockPath, { fsOps: flakyFs, retryDelayMs: 5 });
    assert.equal(fs.existsSync(lockPath), true);
    lock.release();
    assert.equal(fs.existsSync(lockPath), false, 'release() must retry transient EBUSY/EACCES instead of leaking lockfile');
  });
});

describe('SingleFlightQueue', () => {
  it('executes 5 concurrent tasks strictly sequentially and isolates errors', async () => {
    const queue = new SingleFlightQueue();
    let activeCount = 0;
    let maxConcurrent = 0;
    const order = [];

    const tasks = [1, 2, 3, 4, 5].map((id) =>
      queue.run(async () => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        order.push(`start-${id}`);
        await delay(15);
        if (id === 2) {
          activeCount -= 1;
          order.push(`fail-${id}`);
          throw new Error('task 2 failed');
        }
        order.push(`end-${id}`);
        activeCount -= 1;
        return id * 10;
      }),
    );

    const results = await Promise.allSettled(tasks);
    assert.equal(maxConcurrent, 1);
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[0].value, 10);
    assert.equal(results[1].status, 'rejected');
    assert.match(results[1].reason.message, /task 2 failed/);
    assert.equal(results[2].status, 'fulfilled');
    assert.equal(results[2].value, 30);
    assert.equal(results[3].status, 'fulfilled');
    assert.equal(results[3].value, 40);
    assert.equal(results[4].status, 'fulfilled');
    assert.equal(results[4].value, 50);

    assert.deepEqual(order, [
      'start-1',
      'end-1',
      'start-2',
      'fail-2',
      'start-3',
      'end-3',
      'start-4',
      'end-4',
      'start-5',
      'end-5',
    ]);

    // Synchronous throw in fn should also reject cleanly and not stall subsequent tasks
    const syncErrPromise = queue.run(() => {
      throw new Error('sync boom');
    });
    const afterSyncErrPromise = queue.run(async () => 'recovered');
    await assert.rejects(syncErrPromise, /sync boom/);
    assert.equal(await afterSyncErrPromise, 'recovered');
    assert.equal(queue.pending, 0);
  });

  it('times out hung task without blocking subsequent queued tasks', async () => {
    const queue = new SingleFlightQueue();
    const t0 = Date.now();
    const hungPromise = queue.run(
      () => delay(200),
      { timeoutMs: 30 },
    );
    const nextPromise = queue.run(async () => 'after-timeout');

    await assert.rejects(hungPromise, /timed out after 30ms/);
    assert.equal(await nextPromise, 'after-timeout');
    assert.ok(Date.now() - t0 < 150);
    assert.equal(queue.pending, 0);
  });
});

describe('MessageDebouncer', () => {
  it('debounces text-only messages at textMs', async () => {
    const flushes = [];
    const debouncer = new MessageDebouncer({
      textMs: 50,
      mediaMs: 140,
      maxWaitMs: 400,
      onFlush: (payload) => flushes.push({ ...payload, flushedAt: Date.now() }),
    });

    try {
      const t0 = Date.now();
      debouncer.push('chat-1', { id: 'm1', text: 'hi' });
      await delay(20);
      debouncer.push('chat-1', { id: 'm2', text: 'question' });

      await delay(30);
      assert.equal(flushes.length, 0);

      await delay(50);
      assert.equal(flushes.length, 1);
      assert.equal(flushes[0].key, 'chat-1');
      assert.equal(flushes[0].hasMedia, false);
      assert.deepEqual(
        flushes[0].messages.map((m) => m.id),
        ['m1', 'm2'],
      );
      assert.ok(flushes[0].flushedAt - t0 >= 60);
    } finally {
      debouncer.dispose();
    }
  });

  it('never flushes immediately on media and extends active shorter timer to mediaMs', async () => {
    const flushes = [];
    const debouncer = new MessageDebouncer({
      textMs: 40,
      mediaMs: 120,
      maxWaitMs: 500,
      onFlush: (payload) => flushes.push(payload),
    });

    try {
      // Case 1: media arrives alone -> must NOT flush immediately
      debouncer.push('chat-media-only', { id: 'img-1' }, { hasMedia: true });
      assert.equal(flushes.length, 0);
      await delay(60);
      assert.equal(flushes.length, 0);
      await delay(90);
      assert.equal(flushes.length, 1);
      assert.equal(flushes[0].hasMedia, true);

      // Case 2: text arrives first (40ms timer), then media arrives at 15ms -> extends to mediaMs (120ms)
      flushes.length = 0;
      debouncer.push('chat-extend', { id: 't1' }, { hasMedia: false });
      await delay(15);
      debouncer.push('chat-extend', { id: 'img-2' }, { hasMedia: true });
      assert.equal(flushes.length, 0);

      // Past original textMs (40ms) and even 70ms total -> still buffered!
      await delay(65);
      assert.equal(flushes.length, 0);

      // Past mediaMs from media push (120ms) -> flushed
      await delay(90);
      assert.equal(flushes.length, 1);
      assert.equal(flushes[0].hasMedia, true);
      assert.deepEqual(
        flushes[0].messages.map((m) => m.id),
        ['t1', 'img-2'],
      );
    } finally {
      debouncer.dispose();
    }
  });

  it('caps total delay at maxWaitMs and supports flushAll/dispose', async () => {
    const flushes = [];
    const debouncer = new MessageDebouncer({
      textMs: 60,
      mediaMs: 120,
      maxWaitMs: 150,
      onFlush: (payload) => flushes.push({ ...payload, flushedAt: Date.now() }),
    });

    try {
      const start = Date.now();
      debouncer.push('chat-cap', { id: 'm1' });
      await delay(40);
      debouncer.push('chat-cap', { id: 'm2' });
      await delay(40);
      debouncer.push('chat-cap', { id: 'm3' }, { hasMedia: true });

      // Total wait should be capped around 150ms from start, NOT 80 + 120 = 200ms
      await delay(100);
      assert.equal(flushes.length, 1);
      assert.deepEqual(
        flushes[0].messages.map((m) => m.id),
        ['m1', 'm2', 'm3'],
      );
      assert.ok(flushes[0].flushedAt - start < 195);

      // Verify flushAll flushes immediately
      debouncer.push('chat-flushall', { id: 'm4' });
      await debouncer.flushAll();
      assert.equal(flushes.length, 2);
      assert.equal(flushes[1].key, 'chat-flushall');
    } finally {
      debouncer.dispose();
    }
  });

  it('handles async onFlush errors safely on timer flush and flushes all keys on flushAll error', async () => {
    assert.throws(
      () => new MessageDebouncer({ textMs: -1, onFlush: () => {} }),
      RangeError,
    );

    const errors = [];
    const debouncer = new MessageDebouncer({
      textMs: 20,
      mediaMs: 40,
      maxWaitMs: 100,
      onFlush: async () => {
        throw new Error('async flush failed');
      },
      onError: (err, ctx) => errors.push({ message: err.message, key: ctx.key }),
    });

    try {
      debouncer.push('err-chat', { id: 'm1' });
      await delay(60);
      assert.deepEqual(errors, [{ message: 'async flush failed', key: 'err-chat' }]);
    } finally {
      debouncer.dispose();
    }

    const flushedKeys = [];
    const debouncer2 = new MessageDebouncer({
      textMs: 5000,
      mediaMs: 5000,
      maxWaitMs: 10000,
      onFlush: ({ key }) => {
        flushedKeys.push(key);
        if (key === 'k1') {
          throw new Error('sync flush failed');
        }
      },
    });

    try {
      debouncer2.push('k1', { id: '1' });
      debouncer2.push('k2', { id: '2' });
      await assert.rejects(() => debouncer2.flushAll(), /sync flush failed/);
      assert.deepEqual(flushedKeys, ['k1', 'k2']);
      assert.equal(debouncer2._buckets.size, 0);
    } finally {
      debouncer2.dispose();
    }

    // Immediate flush (maxWaitMs = 0) with synchronous throw in onFlush must be caught by onError
    const syncErrors = [];
    const debouncer3 = new MessageDebouncer({
      textMs: 0,
      mediaMs: 0,
      maxWaitMs: 0,
      onFlush: () => {
        throw new Error('immediate sync boom');
      },
      onError: (err, ctx) => syncErrors.push({ message: err.message, key: ctx.key }),
    });

    try {
      assert.equal(debouncer3.push('sync-imm', { id: 'm1' }), true);
      await delay(10);
      assert.deepEqual(syncErrors, [{ message: 'immediate sync boom', key: 'sync-imm' }]);
    } finally {
      debouncer3.dispose();
    }
  });
});
