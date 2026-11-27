import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  FeishuWatchdog,
  parseProcessNames,
  probeControlPipe,
  resolveControlPipeName,
} from '../scripts/feishu-watchdog.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-watchdog-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeMockChild(pid = 43210) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  return child;
}

function makeTestPipeName() {
  const id = crypto.randomUUID();
  return `\\\\.\\pipe\\feishu-agy-copilot-test-${id}`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('FeishuWatchdog', () => {
  it('starts copilot when Feishu.exe appears and skips duplicate spawn when pipe is already alive', async () => {
    const dir = makeTempDir();
    let now = 1_000_000;
    let feishuRunning = false;
    const spawned = [];
    let pingAlive = false;

    const wd = new FeishuWatchdog({
      projectRoot: dir,
      logDir: path.join(dir, 'logs'),
      pipeName: makeTestPipeName(),
      checkFeishuRunningFn: async () => feishuRunning,
      probePipeFn: async (_pipe, cmd) => (cmd === 'ping' && pingAlive ? { ok: true, pid: 999 } : { ok: false }),
      spawnFn: (bin, args, opts) => {
        const child = makeMockChild(1001 + spawned.length);
        spawned.push({ bin, args, opts, child });
        return child;
      },
      killPidTreeFn: async () => true,
      nowFn: () => now,
    });

    // Initially Feishu is not running -> nothing spawned
    await wd.tick();
    assert.equal(spawned.length, 0);

    // Feishu appears, external pipe already alive -> should NOT spawn duplicate
    feishuRunning = true;
    pingAlive = true;
    await wd.tick();
    assert.equal(spawned.length, 0);

    // External pipe down -> should spawn copilot with windowsHide: true
    pingAlive = false;
    await wd.tick();
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].opts.windowsHide, true);
    assert.equal(spawned[0].opts.shell, false);
    assert.deepEqual(spawned[0].opts.stdio, ['ignore', 'pipe', 'pipe']);
    assert.ok(spawned[0].args[0].endsWith(path.join('src', 'index.mjs')));

    // Subsequent tick while child is running -> still 1 process
    await wd.tick();
    assert.equal(spawned.length, 1);
  });

  it('starts 120s grace countdown when Feishu.exe disappears and cancels if Feishu.exe returns within 120s', async () => {
    const dir = makeTempDir();
    let now = 2_000_000;
    let feishuRunning = true;
    const shutdownCalls = [];
    const killedPids = [];
    const child = makeMockChild(2001);

    const wd = new FeishuWatchdog({
      projectRoot: dir,
      logDir: path.join(dir, 'logs'),
      pipeName: makeTestPipeName(),
      exitGraceMs: 120_000,
      checkFeishuRunningFn: async () => feishuRunning,
      probePipeFn: async (_pipe, cmd) => {
        if (cmd === 'shutdown') {
          shutdownCalls.push(now);
          return { ok: true, stopping: true };
        }
        return { ok: false };
      },
      spawnFn: () => child,
      killPidTreeFn: async (pid) => {
        killedPids.push(pid);
        return true;
      },
      nowFn: () => now,
    });

    await wd.tick();
    assert.equal(wd.feishuGoneSince, null);

    // Feishu closes at t=2_000_000
    feishuRunning = false;
    await wd.tick();
    assert.equal(wd.feishuGoneSince, 2_000_000);
    assert.equal(shutdownCalls.length, 0);

    // 119s elapsed -> still inside grace window
    now += 119_000;
    await wd.tick();
    assert.equal(wd.feishuGoneSince, 2_000_000);
    assert.equal(shutdownCalls.length, 0);

    // Feishu returns before 120s -> countdown cancelled
    feishuRunning = true;
    now += 500;
    await wd.tick();
    assert.equal(wd.feishuGoneSince, null);
    assert.equal(shutdownCalls.length, 0);
    assert.equal(killedPids.length, 0);
  });

  it('triggers named-pipe shutdown at 120s and falls back to killPidTreeFn if child hangs', async () => {
    const dir = makeTempDir();
    let now = 3_000_000;
    let feishuRunning = true;
    const shutdownCalls = [];
    const killedPids = [];

    // Case A: Child exits cleanly on shutdown within stopWaitMs -> no taskkill fallback
    const cleanChild = makeMockChild(3001);
    const wdClean = new FeishuWatchdog({
      projectRoot: dir,
      logDir: path.join(dir, 'logs'),
      pipeName: makeTestPipeName(),
      exitGraceMs: 120_000,
      stopWaitMs: 200,
      checkFeishuRunningFn: async () => feishuRunning,
      probePipeFn: async (_pipe, cmd) => {
        if (cmd === 'shutdown') {
          shutdownCalls.push('clean');
          setTimeout(() => cleanChild.emit('close', 0, null), 10);
          return { ok: true, stopping: true };
        }
        return { ok: false };
      },
      spawnFn: () => cleanChild,
      killPidTreeFn: async (pid) => {
        killedPids.push(pid);
        return true;
      },
      nowFn: () => now,
    });

    await wdClean.tick();
    feishuRunning = false;
    await wdClean.tick();
    now += 120_000;
    await wdClean.tick();

    assert.deepEqual(shutdownCalls, ['clean']);
    assert.deepEqual(killedPids, []);

    // Case B: Child ignores shutdown and stays alive past stopWaitMs -> killPidTreeFn called
    feishuRunning = true;
    now = 4_000_000;
    const hungChild = makeMockChild(3002);
    const wdHung = new FeishuWatchdog({
      projectRoot: dir,
      logDir: path.join(dir, 'logs'),
      pipeName: makeTestPipeName(),
      exitGraceMs: 120_000,
      stopWaitMs: 30,
      checkFeishuRunningFn: async () => feishuRunning,
      probePipeFn: async (_pipe, cmd) => {
        if (cmd === 'shutdown') {
          shutdownCalls.push('hung');
          return { ok: true, stopping: true };
        }
        return { ok: false };
      },
      spawnFn: () => hungChild,
      killPidTreeFn: async (pid) => {
        killedPids.push(pid);
        return true;
      },
      nowFn: () => now,
    });

    await wdHung.tick();
    feishuRunning = false;
    await wdHung.tick();
    now += 120_000;
    await wdHung.tick();

    assert.deepEqual(shutdownCalls, ['clean', 'hung']);
    assert.deepEqual(killedPids, [3002]);
  });

  it('performs real node:net pipe round-trip for ping and shutdown via probeControlPipe', async () => {
    const rawPipeName = makeTestPipeName();
    const resolvedPipe = resolveControlPipeName(rawPipeName);
    let shutdownTriggered = false;

    const server = net.createServer((socket) => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.cmd === 'ping') {
            socket.write(`${JSON.stringify({ ok: true, pid: 7777 })}\n`);
          } else if (msg.cmd === 'shutdown') {
            shutdownTriggered = true;
            socket.end(`${JSON.stringify({ ok: true, stopping: true })}\n`);
          }
        }
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(resolvedPipe, resolve);
    });

    try {
      const pingRes = await probeControlPipe(rawPipeName, 'ping', 2000);
      assert.equal(pingRes.ok, true);
      assert.equal(pingRes.pid, 7777);

      const stopRes = await probeControlPipe(rawPipeName, 'shutdown', 2000);
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.stopping, true);
      assert.equal(shutdownTriggered, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      if (process.platform !== 'win32' && fs.existsSync(resolvedPipe)) {
        fs.unlinkSync(resolvedPipe);
      }
    }

    // Probing a non-existent pipe returns ok: false cleanly without throwing
    const deadRes = await probeControlPipe(makeTestPipeName(), 'ping', 500);
    assert.equal(deadRes.ok, false);
  });

  it('applies exponential crash backoff [3000, 10000, 30000] and resets after >60s uptime', async () => {
    const dir = makeTempDir();
    let now = 5_000_000;
    const children = [];

    const wd = new FeishuWatchdog({
      projectRoot: dir,
      logDir: path.join(dir, 'logs'),
      pipeName: makeTestPipeName(),
      checkFeishuRunningFn: async () => true,
      probePipeFn: async () => ({ ok: false }),
      spawnFn: () => {
        const child = makeMockChild(4000 + children.length);
        children.push(child);
        return child;
      },
      nowFn: () => now,
    });

    // Spawn #1 at t=5_000_000
    await wd.tick();
    assert.equal(children.length, 1);

    // Crash #1 after 500ms -> backoff 3000ms
    now += 500;
    children[0].emit('close', 1, null);
    now += 2999;
    await wd.tick();
    assert.equal(children.length, 1, 'should still be in 3000ms backoff');

    now += 1;
    await wd.tick();
    assert.equal(children.length, 2, 'should restart after 3000ms backoff');

    // Crash #2 after 500ms -> backoff 10000ms
    now += 500;
    children[1].emit('close', 1, null);
    now += 9999;
    await wd.tick();
    assert.equal(children.length, 2, 'should still be in 10000ms backoff');

    now += 1;
    await wd.tick();
    assert.equal(children.length, 3, 'should restart after 10000ms backoff');

    // Crash #3 after 500ms -> backoff 30000ms
    now += 500;
    children[2].emit('close', 1, null);
    now += 29999;
    await wd.tick();
    assert.equal(children.length, 3, 'should still be in 30000ms backoff');

    now += 1;
    await wd.tick();
    assert.equal(children.length, 4, 'should restart after 30000ms backoff');

    // Child #4 runs stably for 61s (> 60s), then crashes -> backoff resets to 3000ms
    now += 61_000;
    children[3].emit('close', 1, null);
    now += 3000;
    await wd.tick();
    assert.equal(children.length, 5, 'backoff should reset to 3000ms after >60s uptime');
  });

  it('writes daily logs and prunes copilot-*.log files older than 7 days', async () => {
    const dir = makeTempDir();
    const logDir = path.join(dir, 'logs');
    fs.mkdirSync(logDir, { recursive: true });

    // Fixed timestamp: 2026-11-24 10:00:00 local time
    const fixedNow = new Date(2026, 10, 24, 10, 0, 0, 0).getTime();

    fs.writeFileSync(path.join(logDir, 'copilot-2026-11-15.log'), 'old 9 days\n', 'utf8'); // 9 days old -> prune
    fs.writeFileSync(path.join(logDir, 'copilot-2026-11-16.log'), 'old 8 days\n', 'utf8'); // 8 days old -> prune
    fs.writeFileSync(path.join(logDir, 'copilot-2026-11-17.log'), 'keep 7 days\n', 'utf8'); // 7 days old -> keep
    fs.writeFileSync(path.join(logDir, 'copilot-2026-11-23.log'), 'keep 1 day\n', 'utf8'); // 1 day old -> keep
    fs.writeFileSync(path.join(logDir, 'other-notes.log'), 'unrelated\n', 'utf8'); // non-matching -> keep

    const child = makeMockChild(5001);
    const wd = new FeishuWatchdog({
      projectRoot: dir,
      logDir,
      logRetentionDays: 7,
      pipeName: makeTestPipeName(),
      checkFeishuRunningFn: async () => true,
      probePipeFn: async () => ({ ok: false }),
      spawnFn: () => child,
      nowFn: () => fixedNow,
    });

    await wd.tick();
    child.stdout.emit('data', Buffer.from('hello stdout\n', 'utf8'));
    child.stderr.emit('data', Buffer.from('warn stderr\n', 'utf8'));

    assert.equal(fs.existsSync(path.join(logDir, 'copilot-2026-11-15.log')), false);
    assert.equal(fs.existsSync(path.join(logDir, 'copilot-2026-11-16.log')), false);
    assert.equal(fs.existsSync(path.join(logDir, 'copilot-2026-11-17.log')), true);
    assert.equal(fs.existsSync(path.join(logDir, 'copilot-2026-11-23.log')), true);
    assert.equal(fs.existsSync(path.join(logDir, 'other-notes.log')), true);

    const todayLog = path.join(logDir, 'copilot-2026-11-24.log');
    assert.equal(fs.existsSync(todayLog), true);
    const content = fs.readFileSync(todayLog, 'utf8');
    assert.match(content, /\[watchdog\] Starting copilot/);
    assert.match(content, /\[copilot:stdout\] hello stdout/);
    assert.match(content, /\[copilot:stderr\] warn stderr/);
  });

  it('flushes final stdout/stderr chunks emitted after exit and before close without loss', async () => {
    const dir = makeTempDir();
    const logDir = path.join(dir, 'logs');
    const fixedNow = new Date(2026, 10, 24, 10, 0, 0, 0).getTime();
    const child = makeMockChild(6001);

    const wd = new FeishuWatchdog({
      projectRoot: dir,
      logDir,
      pipeName: makeTestPipeName(),
      checkFeishuRunningFn: async () => true,
      probePipeFn: async () => ({ ok: false }),
      spawnFn: () => child,
      nowFn: () => fixedNow,
    });

    await wd.tick();
    assert.equal(wd._isChildRunning(), true);

    // Emit 'exit' first; handleExit must NOT run until 'close'
    child.emit('exit', 0, null);
    assert.equal(wd._isChildRunning(), true);

    // Final chunks (including trailing fragments without newline) arrive after 'exit' before 'close'
    child.stdout.emit('data', Buffer.from('line-after-exit\nfinal-stdout-tail', 'utf8'));
    child.stderr.emit('data', Buffer.from('err-after-exit\nfinal-stderr-tail', 'utf8'));

    // Now emit 'close' -> flushes remainders and records exit
    child.emit('close', 0, null);
    await wd._childExitPromise;
    assert.equal(wd._isChildRunning(), false);

    const todayLog = path.join(logDir, 'copilot-2026-11-24.log');
    const content = fs.readFileSync(todayLog, 'utf8');
    assert.match(content, /\[copilot:stdout\] line-after-exit/);
    assert.match(content, /\[copilot:stdout\] final-stdout-tail/);
    assert.match(content, /\[copilot:stderr\] err-after-exit/);
    assert.match(content, /\[copilot:stderr\] final-stderr-tail/);
    assert.match(content, /\[watchdog\] Copilot exited \(code=0, signal=null\)/);
  });

  it('supports Feishu.exe + Lark.exe process compatibility and trips/resets rapid-crash circuit breaker', async () => {
    assert.deepEqual(parseProcessNames('Feishu.exe'), ['Feishu.exe', 'Lark.exe']);
    assert.deepEqual(parseProcessNames('Feishu.exe,Lark.exe'), ['Feishu.exe', 'Lark.exe']);
    assert.deepEqual(parseProcessNames(['Lark.exe']), ['Lark.exe']);

    const dir = makeTempDir();
    const logDir = path.join(dir, 'logs');
    let now = 5_000_000;
    let feishuRunning = true;
    const spawned = [];

    const wd = new FeishuWatchdog({
      projectRoot: dir,
      logDir,
      pipeName: makeTestPipeName(),
      checkFeishuRunningFn: async () => feishuRunning,
      probePipeFn: async () => ({ ok: false }),
      crashBackoffMs: [100, 100, 100],
      circuitBreakerMaxCrashes: 3,
      circuitBreakerWindowMs: 60_000,
      spawnFn: () => {
        const child = makeMockChild(7000 + spawned.length);
        spawned.push(child);
        return child;
      },
      nowFn: () => now,
    });

    // 3 rapid crashes trip the circuit breaker
    for (let i = 0; i < 3; i += 1) {
      await wd.tick();
      assert.equal(spawned.length, i + 1);
      now += 1000;
      spawned[i].emit('close', 1, null);
      await wd._childExitPromise;
      now += 200;
    }

    assert.equal(wd._circuitBreakerTripped, true);
    // Subsequent tick while Feishu stays running MUST NOT spawn another child
    await wd.tick();
    assert.equal(spawned.length, 3);

    // When Feishu exits and comes back, circuit breaker resets cleanly and spawns again
    feishuRunning = false;
    await wd.tick();
    assert.equal(wd._circuitBreakerTripped, false);

    feishuRunning = true;
    now += 500;
    await wd.tick();
    assert.equal(spawned.length, 4);
  });

  it('install-watchdog.ps1 parses cleanly and enforces Job-Object breakout + rolling restart contracts', () => {
    const installScriptPath = path.resolve(process.cwd(), 'scripts', 'install-watchdog.ps1');
    const uninstallScriptPath = path.resolve(process.cwd(), 'scripts', 'uninstall-watchdog.ps1');
    const content = fs.readFileSync(installScriptPath, 'utf8');

    // Must launch via Task Scheduler (outside caller's Job Object), never Start-Process wscript.exe
    assert.match(content, /Start-ScheduledTask\s+-TaskName\s+\$TaskName/);
    assert.doesNotMatch(content, /Start-Process\s+-FilePath\s+\$WscriptExe/);

    // Must snapshot existing watchdog PIDs, stop existing watchdog & copilot before launching, and verify fresh PID + pipe ping
    assert.match(content, /\$previousWatchdogPids\s*=/);
    assert.match(content, /Get-ProjectNodeProcesses\s+-ScriptMarker\s+'feishu-watchdog\.mjs'/);
    assert.match(content, /Get-ProjectNodeProcesses\s+-ScriptMarker\s+'src\\index\.mjs'/);
    assert.match(content, /\$previousWatchdogPids\s+-notcontains\s+\$procPid/);
    assert.match(content, /Invoke-ControlPipeCommand\s+-Name\s+\$PipeName\s+-Command\s+'ping'/);

    if (process.platform === 'win32') {
      for (const scriptPath of [installScriptPath, uninstallScriptPath]) {
        const psCmd = `$tokens = $null; $errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${scriptPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }`;
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
          stdio: 'pipe',
          windowsHide: true,
        });
      }
    }
  });
});
