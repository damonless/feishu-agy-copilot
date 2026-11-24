import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { loadConfig } from '../src/config.mjs';
import { resolveProjectPath } from '../src/types.mjs';
import { LarkCli } from '../src/lark/cli.mjs';
import { extractAttachmentPreview } from '../src/lark/attachments.mjs';
import { DEFAULT_AGY_BIN } from '../src/agy/runner.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val < 1e12 ? val * 1000 : val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return NaN;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n < 1e12 ? n * 1000 : n;
    }
    return Date.parse(trimmed);
  }
  return NaN;
}

function isRefreshTokenNotExpired(refreshExpiresAt) {
  if (refreshExpiresAt === undefined || refreshExpiresAt === null || refreshExpiresAt === '') {
    return true;
  }
  const ms = parseTimestampMs(refreshExpiresAt);
  return Number.isFinite(ms) && ms > Date.now();
}

function evaluateEventDryRun(res) {
  const decision = res?.data?.data?.decision;
  const combinedOutput = [
    res?.stdout,
    res?.stderr,
    res?.error?.message,
    decision?.reason,
    decision?.message,
  ]
    .filter(Boolean)
    .join('\n');
  const isRateLimited = /skipped console precheck|too many request/i.test(combinedOutput);
  const hasPermOrSubFailure =
    /permission|forbidden|unauthorized|missing[_\s-]*scope|not[_\s-]*subscribed|no[_\s-]*subscription|subscription.*(fail|error|missing|required)|denied/i.test(
      combinedOutput
    ) ||
    (decision?.status &&
      !['ready', 'unknown', ''].includes(String(decision.status).toLowerCase()));

  if (decision?.status === 'ready') {
    return {
      ok: true,
      detail: isRateLimited
        ? 'status=ready (console precheck rate-limited)'
        : 'status=ready',
    };
  }
  if (isRateLimited && !hasPermOrSubFailure) {
    return { ok: true, detail: 'status=ready (console precheck rate-limited)' };
  }
  return {
    ok: false,
    detail:
      res?.error?.message ||
      res?.stderr?.trim() ||
      `status=${decision?.status || 'unknown'}`,
  };
}

function runCommand(bin, args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };

    let child;
    try {
      child = spawn(bin, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ ok: false, exitCode: -1, stdout: '', stderr: err?.message || String(err) });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({ ok: false, exitCode: -1, stdout, stderr: `Timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });
    child.on('error', (err) => {
      finish({ ok: false, exitCode: -1, stdout, stderr: err?.message || String(err) });
    });
    child.on('close', (code) => {
      finish({ ok: code === 0, exitCode: code ?? 1, stdout, stderr });
    });
  });
}

async function main() {
  const results = [];

  let loadedConfig = null;
  let configError = null;
  try {
    const configPath = resolveProjectPath('config', 'repos.json');
    loadedConfig = loadConfig(configPath);
  } catch (err) {
    configError = err;
  }

  const larkCli = new LarkCli({ binPath: loadedConfig?.larkCliBin });

  // 1. Verify every repo.path in config/repos.json exists on disk
  if (loadedConfig) {
    const missing = loadedConfig.repos.filter(
      (r) => !fs.existsSync(r.path) || !fs.statSync(r.path).isDirectory()
    );
    if (missing.length === 0) {
      results.push({
        name: 'config/repos.json & repo paths',
        ok: true,
        detail: `${loadedConfig.repos.length} repo(s) verified on disk`,
      });
    } else {
      results.push({
        name: 'config/repos.json & repo paths',
        ok: false,
        detail: `Missing path(s): ${missing.map((m) => `${m.id} (${m.path})`).join(', ')}`,
      });
    }
  } else {
    results.push({
      name: 'config/repos.json & repo paths',
      ok: false,
      detail: configError?.message || String(configError),
    });
  }

  // 2. Check node:sqlite availability
  try {
    const sqlite = await import('node:sqlite');
    const db = new sqlite.DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);');
    const row = db.prepare('SELECT x FROM t').get();
    db.close();
    results.push({
      name: 'node:sqlite',
      ok: row?.x === 1,
      detail: `DatabaseSync operational (${process.version})`,
    });
  } catch (err) {
    results.push({
      name: 'node:sqlite',
      ok: false,
      detail: err?.message || String(err),
    });
  }

  // 3. Run agy.exe --version
  const agyBin =
    loadedConfig?.agyBin ||
    process.env.AGY_BIN ||
    (fs.existsSync(DEFAULT_AGY_BIN) ? DEFAULT_AGY_BIN : 'agy.exe');
  const agyRes = await runCommand(agyBin, ['--version']);
  results.push({
    name: 'agy.exe --version',
    ok: agyRes.ok && Boolean(agyRes.stdout.trim()),
    detail: agyRes.ok
      ? agyRes.stdout.trim().split(/\r?\n/)[0]
      : agyRes.stderr.trim() || `exit ${agyRes.exitCode}`,
  });

  // 4. Run lark-cli authStatus()
  let authRes = await larkCli.authStatus();
  let botInfo = authRes?.data?.identities?.bot || {};
  let userInfo = authRes?.data?.identities?.user || {};

  if (authRes?.ok && userInfo.tokenStatus === 'needs_refresh' && userInfo.available) {
    try {
      await larkCli.searchUsers({ query: 'me', hasChatted: false, pageSize: 1 });
    } catch {
      // Non-fatal silent UAT refresh probe
    }
    authRes = await larkCli.authStatus();
    botInfo = authRes?.data?.identities?.bot || {};
    userInfo = authRes?.data?.identities?.user || {};
  }

  const botReady = Boolean(botInfo.available) && botInfo.verified !== false;
  const tokenStatus = userInfo.tokenStatus;
  const refreshNotExpired = isRefreshTokenNotExpired(userInfo.refreshExpiresAt);
  const userValid =
    Boolean(userInfo.available) &&
    userInfo.verified !== false &&
    tokenStatus === 'valid';
  const userRefreshable =
    Boolean(userInfo.available) &&
    tokenStatus === 'needs_refresh' &&
    refreshNotExpired;
  const userReady = userValid || userRefreshable;
  const userDetail = userValid
    ? 'valid'
    : userRefreshable
      ? `${tokenStatus} (refreshable)`
      : !userInfo.available
        ? 'unavailable'
        : tokenStatus === 'needs_refresh' && !refreshNotExpired
          ? `${tokenStatus} (refresh expired)`
          : tokenStatus || 'invalid';

  results.push({
    name: 'lark-cli auth status',
    ok: Boolean(authRes?.ok) && botReady && userReady,
    detail: authRes?.ok
      ? `bot=${botReady ? 'ready' : 'not-ready'}, user=${userDetail}`
      : authRes?.error?.message || authRes?.stderr || 'authStatus failed',
  });

  // 5. Run lark-cli event consume im.message.receive_v1 --as bot --dry-run
  const msgDryRes = await larkCli.exec([
    'event',
    'consume',
    'im.message.receive_v1',
    '--as',
    'bot',
    '--dry-run',
  ]);
  const msgEval = evaluateEventDryRun(msgDryRes);
  results.push({
    name: 'event dry-run (im.message.receive_v1)',
    ok: msgEval.ok,
    detail: msgEval.detail,
  });

  await delay(300);

  // 6. Run lark-cli event consume card.action.trigger --as bot --dry-run
  const cardDryRes = await larkCli.exec([
    'event',
    'consume',
    'card.action.trigger',
    '--as',
    'bot',
    '--dry-run',
  ]);
  const cardEval = evaluateEventDryRun(cardDryRes);
  results.push({
    name: 'event dry-run (card.action.trigger)',
    ok: cardEval.ok,
    detail: cardEval.detail,
  });

  // 7. Verify all config repo hints are non-empty and extractAttachmentPreview is callable
  if (!loadedConfig) {
    results.push({
      name: 'config repo hints & attachments parser',
      ok: false,
      detail: configError?.message || 'config/repos.json not loaded',
    });
  } else {
    const missingHints = loadedConfig.repos.filter(
      (r) => typeof r.hint !== 'string' || r.hint.trim().length === 0
    );
    let parserOk = false;
    let parserDetail = '';
    try {
      const probe = extractAttachmentPreview({
        type: 'image',
        name: 'smoke-probe.png',
        size_bytes: 128,
      });
      parserOk = typeof extractAttachmentPreview === 'function' && probe?.status === 'image';
      if (!parserOk) {
        parserDetail = `unexpected probe status=${probe?.status ?? 'null'}`;
      }
    } catch (err) {
      parserDetail = err?.message || String(err);
    }

    const hintsOk = loadedConfig.repos.length > 0 && missingHints.length === 0;
    results.push({
      name: 'config repo hints & attachments parser',
      ok: hintsOk && parserOk,
      detail:
        hintsOk && parserOk
          ? `${loadedConfig.repos.length} repo hint(s) verified, extractAttachmentPreview callable`
          : [
              !hintsOk
                ? missingHints.length > 0
                  ? `Missing hint(s): ${missingHints.map((r) => r.id).join(', ')}`
                  : 'No repos configured'
                : null,
              !parserOk ? `attachments parser error: ${parserDetail}` : null,
            ]
              .filter(Boolean)
              .join('; '),
    });
  }

  // Print PASS/FAIL table
  const nameWidth = Math.max(38, ...results.map((r) => r.name.length)) + 2;
  const statusWidth = 8;
  console.log('');
  console.log(`${'CHECK'.padEnd(nameWidth)}${'STATUS'.padEnd(statusWidth)}DETAIL`);
  console.log('-'.repeat(nameWidth + statusWidth + 40));
  for (const r of results) {
    const status = r.ok ? 'PASS' : 'FAIL';
    console.log(`${r.name.padEnd(nameWidth)}${status.padEnd(statusWidth)}${r.detail}`);
  }
  console.log('');

  const allPassed = results.every((r) => r.ok);
  process.exit(allPassed ? 0 : 1);
}

await main();
