import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { acquireSingleInstanceLock } from '../src/core/locks.mjs';
import { PROJECT_ROOT, resolveProjectPath } from '../src/types.mjs';

const DEFAULT_PIPE_NAME = '\\\\.\\pipe\\feishu-agy-copilot-ctl';
const DEFAULT_PROCESS_NAMES = Object.freeze(['Feishu.exe', 'Lark.exe']);
const DEFAULT_CRASH_BACKOFF_MS = [3000, 10000, 30000];
const DEFAULT_STABILITY_RESET_MS = 60000;
const DEFAULT_CIRCUIT_BREAKER_MAX_CRASHES = 5;
const DEFAULT_CIRCUIT_BREAKER_WINDOW_MS = 120000;
const LOG_FILE_PATTERN = /^copilot-(\d{4})-(\d{2})-(\d{2})\.log$/;

export function parseProcessNames(processName) {
  if (Array.isArray(processName)) {
    const cleaned = processName.map((n) => String(n ?? '').trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : [...DEFAULT_PROCESS_NAMES];
  }
  const raw = typeof processName === 'string' ? processName.trim() : '';
  if (!raw) return [...DEFAULT_PROCESS_NAMES];
  if (raw.toLowerCase() === 'feishu.exe') {
    return ['Feishu.exe', 'Lark.exe'];
  }
  const parts = raw
    .split(/[,;|]+/)
    .map((n) => n.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [...DEFAULT_PROCESS_NAMES];
}

export function resolveControlPipeName(pipeName) {
  const raw = typeof pipeName === 'string' && pipeName.trim() ? pipeName.trim() : DEFAULT_PIPE_NAME;
  if (process.platform === 'win32') {
    return raw;
  }
  if (raw.startsWith('\\\\.\\pipe\\')) {
    const base = raw.slice('\\\\.\\pipe\\'.length).replace(/[^A-Za-z0-9_.-]/g, '_');
    return path.join(os.tmpdir(), `${base || 'feishu-agy-copilot-ctl'}.sock`);
  }
  return raw;
}

export function probeControlPipe(pipeName, cmd = 'ping', timeoutMs = 2000) {
  const targetPipe = resolveControlPipeName(pipeName);
  const payloadObj = typeof cmd === 'string' ? { cmd } : cmd;
  const serialized = `${JSON.stringify(payloadObj)}\n`;

  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const socket = net.createConnection(targetPipe);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // Ignore destroy errors
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: `Control pipe probe timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    socket.setEncoding('utf8');

    socket.on('connect', () => {
      try {
        socket.write(serialized, 'utf8');
      } catch (err) {
        finish({ ok: false, error: err?.message || String(err) });
      }
    });

    socket.on('data', (chunk) => {
      buffer += chunk;
      const newlineIdx = buffer.indexOf('\n');
      if (newlineIdx === -1) return;
      const line = buffer.slice(0, newlineIdx).trim();
      if (!line) return;
      try {
        const parsed = JSON.parse(line);
        finish({
          ok: Boolean(parsed?.ok),
          ...parsed,
        });
      } catch (err) {
        finish({ ok: false, error: `Invalid JSON response: ${err?.message || String(err)}` });
      }
    });

    socket.on('error', (err) => {
      finish({ ok: false, error: err?.message || String(err), code: err?.code });
    });

    socket.on('close', () => {
      const trimmed = buffer.trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed);
          finish({ ok: Boolean(parsed?.ok), ...parsed });
          return;
        } catch {
          // Fall through to closed without response
        }
      }
      finish({ ok: false, error: 'Control pipe closed without response' });
    });
  });
}

function checkSingleWindowsProcess(procName) {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const finish = (running) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(running);
    };

    let child;
    try {
      child = spawn('tasklist', ['/FI', `IMAGENAME eq ${procName}`, '/FO', 'CSV', '/NH'], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      finish(false);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error
      }
      finish(false);
    }, 5000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    child.stdout?.on('data', (chunk) => {
      stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });
    child.on('error', () => finish(false));
    child.on('close', () => {
      const needle = `"${procName.toLowerCase()}"`;
      finish(stdout.toLowerCase().includes(needle));
    });
  });
}

async function defaultCheckFeishuRunning(processName = 'Feishu.exe') {
  if (process.platform !== 'win32') {
    return false;
  }
  const names = parseProcessNames(processName);
  for (const name of names) {
    if (await checkSingleWindowsProcess(name)) {
      return true;
    }
  }
  return false;
}

function defaultKillPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve(false);
  }
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 'SIGKILL');
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(ok);
    };

    let child;
    try {
      child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      finish(false);
      return;
    }

    const timer = setTimeout(() => finish(false), 5000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

function formatLocalDate(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatLocalTimestamp(ts) {
  const d = new Date(ts);
  const datePart = formatLocalDate(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${datePart} ${hh}:${mm}:${ss}.${ms}`;
}

export class FeishuWatchdog {
  constructor({
    projectRoot = PROJECT_ROOT,
    nodeBin = process.execPath,
    pipeName = DEFAULT_PIPE_NAME,
    processName = 'Feishu.exe',
    pollIntervalMs = 3000,
    exitGraceMs = 120000,
    stopWaitMs = 15000,
    logDir,
    logRetentionDays = 7,
    checkFeishuRunningFn,
    spawnFn = spawn,
    probePipeFn = probeControlPipe,
    killPidTreeFn = defaultKillPidTree,
    nowFn = () => Date.now(),
    crashBackoffMs = DEFAULT_CRASH_BACKOFF_MS,
    stabilityResetMs = DEFAULT_STABILITY_RESET_MS,
    circuitBreakerMaxCrashes = DEFAULT_CIRCUIT_BREAKER_MAX_CRASHES,
    circuitBreakerWindowMs = DEFAULT_CIRCUIT_BREAKER_WINDOW_MS,
  } = {}) {
    this.projectRoot = projectRoot;
    this.nodeBin = nodeBin || process.execPath;
    this.pipeName = resolveControlPipeName(pipeName);
    this.processNames = parseProcessNames(processName);
    this.processName = this.processNames.join('/');
    this.pollIntervalMs = pollIntervalMs;
    this.exitGraceMs = exitGraceMs;
    this.stopWaitMs = stopWaitMs;
    this.logDir = logDir || path.join(this.projectRoot, 'logs');
    this.logRetentionDays = Math.max(1, Number(logRetentionDays) || 7);

    this.checkFeishuRunningFn =
      checkFeishuRunningFn || (() => defaultCheckFeishuRunning(this.processNames));
    this.spawnFn = spawnFn;
    this.probePipeFn = probePipeFn;
    this.killPidTreeFn = killPidTreeFn;
    this.nowFn = nowFn;
    this.crashBackoffMs =
      Array.isArray(crashBackoffMs) && crashBackoffMs.length > 0
        ? crashBackoffMs
        : DEFAULT_CRASH_BACKOFF_MS;
    this.stabilityResetMs = stabilityResetMs;
    this.circuitBreakerMaxCrashes = Math.max(1, Number(circuitBreakerMaxCrashes) || DEFAULT_CIRCUIT_BREAKER_MAX_CRASHES);
    this.circuitBreakerWindowMs = Math.max(1000, Number(circuitBreakerWindowMs) || DEFAULT_CIRCUIT_BREAKER_WINDOW_MS);

    this.feishuGoneSince = null;
    this._child = null;
    this._childExited = true;
    this._childExitPromise = null;
    this._childStartedAt = null;
    this._intentionalStop = false;
    this._crashCount = 0;
    this._nextRestartAt = 0;
    this._recentCrashTimestamps = [];
    this._circuitBreakerTripped = false;

    this._timer = null;
    this._tickPromise = null;
    this._disposed = false;
    this._lastLogDate = null;
  }

  _ensureLogDir() {
    fs.mkdirSync(this.logDir, { recursive: true });
  }

  writeLog(source, message) {
    const text = String(message ?? '').replace(/\r?\n$/, '');
    if (!text) return;
    const now = this.nowFn();
    const dateKey = formatLocalDate(now);
    const stamp = formatLocalTimestamp(now);
    try {
      this._ensureLogDir();
      if (this._lastLogDate !== dateKey) {
        this._lastLogDate = dateKey;
        this.pruneOldLogs();
      }
      const logPath = path.join(this.logDir, `copilot-${dateKey}.log`);
      const lines = text.split(/\r?\n/).map((line) => `[${stamp}] [${source}] ${line}\n`);
      fs.appendFileSync(logPath, lines.join(''), 'utf8');
    } catch {
      // Never crash watchdog on log write failures
    }
  }

  pruneOldLogs() {
    if (!fs.existsSync(this.logDir)) {
      return 0;
    }
    const nowDate = new Date(this.nowFn());
    const todayUtc = Date.UTC(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
    let deleted = 0;
    let entries = [];
    try {
      entries = fs.readdirSync(this.logDir);
    } catch {
      return 0;
    }

    for (const name of entries) {
      const match = LOG_FILE_PATTERN.exec(name);
      if (!match) continue;
      const fileUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
      const ageDays = Math.floor((todayUtc - fileUtc) / 86400000);
      if (ageDays > this.logRetentionDays) {
        try {
          fs.unlinkSync(path.join(this.logDir, name));
          deleted += 1;
        } catch {
          // Ignore individual unlink failures
        }
      }
    }
    return deleted;
  }

  _isChildRunning() {
    return Boolean(this._child) && !this._childExited;
  }

  _clearChildState() {
    this._child = null;
    this._childExited = true;
    this._childExitPromise = null;
    this._childStartedAt = null;
  }

  _attachStreamLogger(stream, label) {
    if (!stream || typeof stream.on !== 'function') {
      return () => {};
    }
    let remainder = '';
    stream.on('data', (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      remainder += text;
      const parts = remainder.split(/\r?\n/);
      remainder = parts.pop() ?? '';
      for (const line of parts) {
        if (line.length > 0) {
          this.writeLog(label, line);
        }
      }
    });
    return () => {
      if (remainder.trim().length > 0) {
        this.writeLog(label, remainder);
        remainder = '';
      }
    };
  }

  _spawnCopilot(now) {
    const entryScript = path.join(this.projectRoot, 'src', 'index.mjs');
    this.writeLog('watchdog', `Starting copilot (${this.nodeBin} ${entryScript})`);

    const child = this.spawnFn(this.nodeBin, [entryScript], {
      cwd: this.projectRoot,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this._child = child;
    this._childExited = false;
    this._childStartedAt = now;
    this._intentionalStop = false;

    const flushStdout = this._attachStreamLogger(child.stdout, 'copilot:stdout');
    const flushStderr = this._attachStreamLogger(child.stderr, 'copilot:stderr');

    let settled = false;
    let resolveExit;
    this._childExitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });

    const handleExit = (code, signal, err = null) => {
      if (settled) return;
      settled = true;
      flushStdout();
      flushStderr();

      const exitNow = this.nowFn();
      const startedAt = this._childStartedAt;
      const wasIntentional = this._intentionalStop;

      this._childExited = true;
      this._child = null;
      this._childStartedAt = null;
      this._intentionalStop = false;

      if (err) {
        this.writeLog('watchdog', `Copilot spawn/process error: ${err?.message || String(err)}`);
      } else {
        this.writeLog('watchdog', `Copilot exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
      }

      if (!wasIntentional) {
        const uptimeMs = startedAt !== null ? exitNow - startedAt : 0;
        if (uptimeMs > this.stabilityResetMs) {
          this._crashCount = 0;
          this._recentCrashTimestamps = [];
        }
        const idx = Math.min(this._crashCount, this.crashBackoffMs.length - 1);
        const delayMs = this.crashBackoffMs[idx];
        this._crashCount += 1;
        this._nextRestartAt = exitNow + delayMs;
        this._recentCrashTimestamps = this._recentCrashTimestamps
          .filter((t) => exitNow - t <= this.circuitBreakerWindowMs)
          .concat(exitNow);
        if (this._recentCrashTimestamps.length >= this.circuitBreakerMaxCrashes) {
          this._circuitBreakerTripped = true;
          this.writeLog(
            'watchdog',
            `Circuit breaker tripped: ${this._recentCrashTimestamps.length} rapid crashes within ${Math.round(
              this.circuitBreakerWindowMs / 1000
            )}s. Pausing auto-restart until Feishu restarts. Run "npm.cmd run smoke" to diagnose.`
          );
        } else {
          this.writeLog(
            'watchdog',
            `Unexpected copilot exit (uptime=${uptimeMs}ms); crashCount=${this._crashCount}, backoff=${delayMs}ms`
          );
        }
      }

      resolveExit({ code, signal });
    };

    child.on('error', (err) => handleExit(-1, null, err));
    child.on('close', (code, signal) => handleExit(code, signal));
  }

  async _waitForChildExit(timeoutMs) {
    if (!this._isChildRunning() || !this._childExitPromise) {
      return true;
    }
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const exited = await Promise.race([
      this._childExitPromise.then(() => true),
      timeoutPromise,
    ]);
    if (timer) clearTimeout(timer);
    return exited;
  }

  async _gracefulStopCopilot(reason) {
    const pid = this._child?.pid;
    this._intentionalStop = true;
    this.writeLog('watchdog', `Stopping copilot (${reason}); sending shutdown to control pipe.`);
    await this.probePipeFn(this.pipeName, 'shutdown', 3000);

    if (this._isChildRunning()) {
      const exited = await this._waitForChildExit(this.stopWaitMs);
      if (!exited && this._isChildRunning()) {
        this.writeLog(
          'watchdog',
          `Copilot (pid=${pid ?? 'unknown'}) did not exit within ${this.stopWaitMs}ms; killing process tree.`
        );
        if (pid) {
          await this.killPidTreeFn(pid);
        }
        this._clearChildState();
      }
    }

    this.feishuGoneSince = null;
    this._crashCount = 0;
    this._nextRestartAt = 0;
    this._intentionalStop = false;
  }

  async tick() {
    if (this._disposed) {
      return;
    }
    if (this._tickPromise) {
      return this._tickPromise;
    }

    this._tickPromise = (async () => {
      const now = this.nowFn();
      const feishuRunning = Boolean(await this.checkFeishuRunningFn());

      if (feishuRunning) {
        if (this.feishuGoneSince !== null) {
          this.writeLog('watchdog', `${this.processName} detected again; cancelling exit grace countdown.`);
          this.feishuGoneSince = null;
        }

        if (this._isChildRunning()) {
          if (this._childStartedAt !== null && now - this._childStartedAt > this.stabilityResetMs) {
            this._crashCount = 0;
            this._nextRestartAt = 0;
          }
          return;
        }

        const pingRes = await this.probePipeFn(this.pipeName, 'ping', 1500);
        if (pingRes?.ok) {
          return;
        }

        if (this._circuitBreakerTripped) {
          return;
        }

        if (now < this._nextRestartAt) {
          return;
        }

        this._spawnCopilot(now);
        return;
      }

      // Feishu/Lark is NOT running: reset circuit breaker so restarting Feishu retries cleanly
      if (this._circuitBreakerTripped) {
        this._circuitBreakerTripped = false;
        this._crashCount = 0;
        this._recentCrashTimestamps = [];
        this._nextRestartAt = 0;
        this.writeLog('watchdog', `${this.processName} exited; circuit breaker reset.`);
      }
      const childRunning = this._isChildRunning();
      let pipeRunning = false;
      if (!childRunning) {
        const pingRes = await this.probePipeFn(this.pipeName, 'ping', 1500);
        pipeRunning = Boolean(pingRes?.ok);
      }

      if (!childRunning && !pipeRunning) {
        this.feishuGoneSince = null;
        return;
      }

      if (this.feishuGoneSince === null) {
        this.feishuGoneSince = now;
        this.writeLog(
          'watchdog',
          `${this.processName} not running; starting ${this.exitGraceMs}ms exit grace countdown.`
        );
      }

      if (now - this.feishuGoneSince >= this.exitGraceMs) {
        await this._gracefulStopCopilot('feishu_exit_grace_elapsed');
      }
    })().finally(() => {
      this._tickPromise = null;
    });

    return this._tickPromise;
  }

  start() {
    if (this._timer) {
      return;
    }
    this._disposed = false;
    this._ensureLogDir();
    this.pruneOldLogs();
    this.writeLog(
      'watchdog',
      `Watchdog started (process=${this.processName}, poll=${this.pollIntervalMs}ms, grace=${this.exitGraceMs}ms)`
    );

    void this.tick().catch((err) => {
      this.writeLog('watchdog', `Initial tick error: ${err?.message || String(err)}`);
    });

    this._timer = setInterval(() => {
      void this.tick().catch((err) => {
        this.writeLog('watchdog', `Tick error: ${err?.message || String(err)}`);
      });
    }, this.pollIntervalMs);
  }

  async stop() {
    this._disposed = true;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (this._tickPromise) {
      try {
        await this._tickPromise;
      } catch {
        // Ignore in-flight tick error during stop
      }
    }
    if (this._isChildRunning()) {
      await this._gracefulStopCopilot('watchdog_stop');
    }
    this.writeLog('watchdog', 'Watchdog stopped.');
  }
}

export function isMainModule(metaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return path.resolve(argv1) === path.resolve(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

async function runWatchdogCli() {
  const lock = acquireSingleInstanceLock(resolveProjectPath('data', 'watchdog.lock'));
  let watchdog = null;
  let stopping = false;

  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    try {
      if (watchdog) {
        watchdog.writeLog('watchdog', `Received ${signal}; shutting down watchdog.`);
        await watchdog.stop();
      }
    } finally {
      try {
        lock.release();
      } catch {
        // Ignore lock release error
      }
      process.exit(0);
    }
  };

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
    process.on(sig, () => void shutdown(sig));
  }

  let watchdogCfg = {};
  try {
    const cfg = loadConfig(resolveProjectPath('config', 'repos.json'));
    watchdogCfg = cfg.watchdog || {};
  } catch {
    watchdogCfg = {};
  }

  watchdog = new FeishuWatchdog({
    projectRoot: PROJECT_ROOT,
    processName: watchdogCfg.processName || 'Feishu.exe',
    pollIntervalMs: watchdogCfg.pollIntervalMs ?? 3000,
    exitGraceMs: watchdogCfg.exitGraceMs ?? 120000,
    pipeName: watchdogCfg.pipeName || DEFAULT_PIPE_NAME,
  });

  watchdog.start();
}

if (isMainModule()) {
  await runWatchdogCli();
}
