import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { loadConfig } from '../src/config.mjs';
import { resolveProjectPath } from '../src/types.mjs';
import { LarkCli } from '../src/lark/cli.mjs';
import { DEFAULT_AGY_BIN } from '../src/agy/runner.mjs';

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
  const larkCli = new LarkCli();

  // 1. Load config/repos.json and verify every repo.path exists on disk
  try {
    const configPath = resolveProjectPath('config', 'repos.json');
    const config = loadConfig(configPath);
    const missing = config.repos.filter(
      (r) => !fs.existsSync(r.path) || !fs.statSync(r.path).isDirectory()
    );
    if (missing.length === 0) {
      results.push({
        name: 'config/repos.json & repo paths',
        ok: true,
        detail: `${config.repos.length} repo(s) verified on disk`,
      });
    } else {
      results.push({
        name: 'config/repos.json & repo paths',
        ok: false,
        detail: `Missing path(s): ${missing.map((m) => `${m.id} (${m.path})`).join(', ')}`,
      });
    }
  } catch (err) {
    results.push({
      name: 'config/repos.json & repo paths',
      ok: false,
      detail: err?.message || String(err),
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
  const agyBin = fs.existsSync(DEFAULT_AGY_BIN) ? DEFAULT_AGY_BIN : 'agy.exe';
  const agyRes = await runCommand(agyBin, ['--version']);
  results.push({
    name: 'agy.exe --version',
    ok: agyRes.ok && Boolean(agyRes.stdout.trim()),
    detail: agyRes.ok
      ? agyRes.stdout.trim().split(/\r?\n/)[0]
      : agyRes.stderr.trim() || `exit ${agyRes.exitCode}`,
  });

  // 4. Run lark-cli authStatus()
  const authRes = await larkCli.authStatus();
  const botInfo = authRes?.data?.identities?.bot || {};
  const userInfo = authRes?.data?.identities?.user || {};
  const botReady = Boolean(botInfo.available) && botInfo.verified !== false;
  const userReady =
    Boolean(userInfo.available) &&
    userInfo.verified !== false &&
    userInfo.tokenStatus === 'valid';
  results.push({
    name: 'lark-cli auth status',
    ok: Boolean(authRes?.ok) && botReady && userReady,
    detail: authRes?.ok
      ? `bot=${botReady ? 'ready' : 'not-ready'}, user=${userReady ? 'valid' : authRes?.data?.identities?.user?.tokenStatus || 'invalid'}`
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
  const msgReady = msgDryRes?.data?.data?.decision?.status === 'ready';
  results.push({
    name: 'event dry-run (im.message.receive_v1)',
    ok: Boolean(msgDryRes?.ok) && msgReady,
    detail: msgReady
      ? 'status=ready'
      : msgDryRes?.error?.message || msgDryRes?.stderr || `status=${msgDryRes?.data?.data?.decision?.status || 'unknown'}`,
  });

  // 6. Run lark-cli event consume card.action.trigger --as bot --dry-run
  const cardDryRes = await larkCli.exec([
    'event',
    'consume',
    'card.action.trigger',
    '--as',
    'bot',
    '--dry-run',
  ]);
  const cardReady = cardDryRes?.data?.data?.decision?.status === 'ready';
  results.push({
    name: 'event dry-run (card.action.trigger)',
    ok: Boolean(cardDryRes?.ok) && cardReady,
    detail: cardReady
      ? 'status=ready'
      : cardDryRes?.error?.message || cardDryRes?.stderr || `status=${cardDryRes?.data?.data?.decision?.status || 'unknown'}`,
  });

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
