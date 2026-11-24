import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { loadConfig, reloadRepos } from '../src/config.mjs';
import { MessageDebouncer } from '../src/core/debouncer.mjs';
import { SingleFlightQueue, acquireSingleInstanceLock } from '../src/core/locks.mjs';
import { CopilotDb } from '../src/store/db.mjs';
import { CASE_STATES, resolveProjectPath } from '../src/types.mjs';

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
    assert.equal(cfg.triage.model, 'gemini-3.8-flash-low');
    assert.equal(cfg.codeQa.timeoutMs, 180000);
    assert.equal(cfg.flagPoller.enabled, true);
    assert.equal(cfg.authCheckIntervalMs, 21600000);
    assert.deepEqual(cfg.repos, [{ id: 'r1', label: 'r1', path: '/tmp/r1', hint: '' }]);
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
        flagPoller: { enabled: 'yes', intervalMs: null },
      }),
      'utf8',
    );
    const cfg = loadConfig(cfgPath);
    assert.equal(cfg.debounce.textMs, 8000);
    assert.equal(cfg.debounce.mediaMs, 15000);
    assert.equal(cfg.debounce.maxWaitMs, 45000);
    assert.equal(cfg.triage.mode, 'stream');
    assert.equal(cfg.triage.timeoutMs, 90000);
    assert.equal(cfg.triage.recycleAfterTurns, 10);
    assert.equal(cfg.flagPoller.enabled, true);
    assert.equal(cfg.flagPoller.intervalMs, 60000);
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
      fileDb.setKv('k', 'v');
      assert.equal(fileDb.getKv('k'), 'v');
      assert.equal(fs.existsSync(fileDbPath), true);
    } finally {
      fileDb.close();
      fileDb.close(); // idempotent close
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
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
    lock3.release();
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

    // 2. Concurrent processes racing to recover stale lock -> strictly 1 winner
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, startedAt: 0 }), 'utf8');
    const contenderScript = [
      `import { acquireSingleInstanceLock } from ${JSON.stringify(locksModuleUrl)};`,
      `try {`,
      `  const lock = acquireSingleInstanceLock(${JSON.stringify(lockPath)});`,
      `  process.stdout.write('WON\\n');`,
      `  setTimeout(() => { lock.release(); process.exit(0); }, 250);`,
      `} catch {`,
      `  process.exit(1);`,
      `}`,
    ].join('\n');

    const contenders = Array.from({ length: 4 }, () =>
      spawn(process.execPath, ['--input-type=module', '-e', contenderScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );

    const exitCodes = await Promise.all(
      contenders.map(
        (child) =>
          new Promise((resolve) => {
            child.on('exit', (code) => resolve(code));
          }),
      ),
    );
    const winners = exitCodes.filter((c) => c === 0);
    assert.equal(winners.length, 1);
    assert.equal(fs.existsSync(lockPath), false);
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
  });
});
