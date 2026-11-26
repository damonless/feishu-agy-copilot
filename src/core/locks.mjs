import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveProjectPath } from '../types.mjs';

const TRANSIENT_FS_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
    return;
  }
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, Math.floor(ms));
  } catch {
    // Ignore environments where Atomics.wait is disallowed
  }
}

export function parseTasklistCsvMatch(output, pid, expectedExecName) {
  if (!expectedExecName) {
    return true;
  }
  const trimmed = typeof output === 'string' ? output.trim() : '';
  if (!trimmed) {
    return false;
  }
  const targetPid = Number(pid);
  const expectedLower = expectedExecName.toLowerCase();
  for (const line of trimmed.split(/\r?\n/)) {
    const match = line.trim().match(/^"([^"]+)","(\d+)"/);
    if (!match) {
      continue;
    }
    const rowExec = match[1].toLowerCase();
    const rowPid = Number(match[2]);
    if (!Number.isInteger(targetPid) || targetPid <= 0 || rowPid === targetPid) {
      return rowExec === expectedLower;
    }
  }
  // tasklist exited cleanly with no CSV process rows (e.g. English "INFO: ..." or GBK-decoded localized output)
  return false;
}

function verifyWindowsProcessMatch(pid, expectedExecName) {
  if (process.platform !== 'win32' || !expectedExecName) {
    return true;
  }
  try {
    const out = execFileSync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', timeout: 2000, windowsHide: true },
    );
    return parseTasklistCsvMatch(out, pid, expectedExecName);
  } catch {
    // On tool/timeout error, keep safe conservative alive assumption
    return true;
  }
}

function defaultIsPidAlive(pid, expectedExecName = null) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return verifyWindowsProcessMatch(pid, expectedExecName);
  } catch (err) {
    if (err?.code === 'EPERM') {
      return verifyWindowsProcessMatch(pid, expectedExecName);
    }
    return false;
  }
}

function readLockInfo(lockPath, fsOps = fs) {
  try {
    const raw = fsOps.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    const pid = Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed.pid : null;
    const startedAt =
      typeof parsed?.startedAt === 'number' && Number.isFinite(parsed.startedAt)
        ? parsed.startedAt
        : null;
    const instanceId =
      typeof parsed?.instanceId === 'string' && parsed.instanceId.trim() !== ''
        ? parsed.instanceId.trim()
        : null;
    const execName =
      typeof parsed?.execName === 'string' && parsed.execName.trim() !== ''
        ? parsed.execName.trim()
        : null;
    return { pid, startedAt, instanceId, execName, exists: true, readBusy: false };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        pid: null,
        startedAt: null,
        instanceId: null,
        execName: null,
        exists: false,
        readBusy: false,
      };
    }
    if (TRANSIENT_FS_ERROR_CODES.has(err?.code)) {
      return {
        pid: null,
        startedAt: null,
        instanceId: null,
        execName: null,
        exists: true,
        readBusy: true,
      };
    }
    return {
      pid: null,
      startedAt: null,
      instanceId: null,
      execName: null,
      exists: true,
      readBusy: false,
    };
  }
}

function writeAtomicLockFile(lockPath, payload, fsOps = fs) {
  const tmpPath = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fsOps.writeFileSync(tmpPath, payload, { encoding: 'utf8', flag: 'wx' });
  try {
    try {
      fsOps.linkSync(tmpPath, lockPath);
    } catch (err) {
      if (err?.code === 'EXDEV' || err?.code === 'EPERM' || err?.code === 'ENOSYS') {
        fsOps.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      } else {
        throw err;
      }
    }
  } finally {
    try {
      fsOps.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup errors
    }
  }
}

function tryRemoveStaleLock(lockPath, isPidAliveFn, fsOps = fs) {
  const cleanupPath = `${lockPath}.cleanup`;
  const cleanupInstanceId = crypto.randomUUID();
  const cleanupPayload = JSON.stringify({
    pid: process.pid,
    instanceId: cleanupInstanceId,
    execName: path.basename(process.execPath),
    startedAt: Date.now(),
  });

  let acquiredCleanup = false;
  try {
    writeAtomicLockFile(cleanupPath, cleanupPayload, fsOps);
    acquiredCleanup = true;
  } catch (err) {
    if (TRANSIENT_FS_ERROR_CODES.has(err?.code)) {
      return 'busy';
    }
    if (err?.code !== 'EEXIST') {
      throw err;
    }
    const cleanupInfo = readLockInfo(cleanupPath, fsOps);
    if (cleanupInfo.readBusy) {
      return 'busy';
    }
    const isExpired =
      cleanupInfo.startedAt !== null && Date.now() - cleanupInfo.startedAt > 5000;
    const ownerDead =
      !cleanupInfo.exists ||
      cleanupInfo.pid === null ||
      !isPidAliveFn(cleanupInfo.pid, cleanupInfo.execName);
    if (ownerDead || isExpired) {
      try {
        fsOps.unlinkSync(cleanupPath);
      } catch (unlinkErr) {
        if (TRANSIENT_FS_ERROR_CODES.has(unlinkErr?.code)) {
          return 'busy';
        }
        if (unlinkErr?.code !== 'ENOENT') {
          throw unlinkErr;
        }
      }
      try {
        writeAtomicLockFile(cleanupPath, cleanupPayload, fsOps);
        acquiredCleanup = true;
      } catch (retryErr) {
        if (retryErr?.code === 'EEXIST' || TRANSIENT_FS_ERROR_CODES.has(retryErr?.code)) {
          return 'busy';
        }
        throw retryErr;
      }
    } else {
      return 'busy';
    }
  }

  if (!acquiredCleanup) {
    return 'busy';
  }

  try {
    const currentInfo = readLockInfo(lockPath, fsOps);
    if (!currentInfo.exists) {
      return 'missing';
    }
    if (currentInfo.readBusy) {
      return 'busy';
    }
    if (currentInfo.pid !== null && isPidAliveFn(currentInfo.pid, currentInfo.execName)) {
      throw new Error(`Another feishu-agy-copilot instance is already running (PID ${currentInfo.pid})`);
    }
    try {
      fsOps.unlinkSync(lockPath);
      return 'removed';
    } catch (unlinkErr) {
      if (unlinkErr?.code === 'ENOENT') {
        return 'missing';
      }
      if (TRANSIENT_FS_ERROR_CODES.has(unlinkErr?.code)) {
        return 'busy';
      }
      throw unlinkErr;
    }
  } finally {
    const cleanupInfo = readLockInfo(cleanupPath, fsOps);
    if (cleanupInfo.pid === process.pid && cleanupInfo.instanceId === cleanupInstanceId) {
      try {
        fsOps.unlinkSync(cleanupPath);
      } catch {
        // Ignore cleanup release errors
      }
    }
  }
}

export function acquireSingleInstanceLock(
  lockPath = resolveProjectPath('data', 'copilot.lock'),
  { isPidAliveFn, fsOps = fs, retryDelayMs = 20 } = {},
) {
  const checkPidAlive =
    typeof isPidAliveFn === 'function' ? isPidAliveFn : defaultIsPidAlive;

  fsOps.mkdirSync(path.dirname(lockPath), { recursive: true });

  const instanceId = crypto.randomUUID();
  const execName = path.basename(process.execPath);
  const payload = JSON.stringify({
    pid: process.pid,
    instanceId,
    execName,
    startedAt: Date.now(),
  });

  const maxAttempts = 8;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      writeAtomicLockFile(lockPath, payload, fsOps);
      let released = false;
      return {
        lockPath,
        pid: process.pid,
        instanceId,
        release() {
          if (released) {
            return;
          }
          released = true;
          for (let relAttempt = 0; relAttempt < 5; relAttempt += 1) {
            const currentInfo = readLockInfo(lockPath, fsOps);
            if (!currentInfo.exists) {
              return;
            }
            if (currentInfo.readBusy) {
              if (relAttempt < 4) {
                sleepSync(retryDelayMs * (relAttempt + 1));
                continue;
              }
              return;
            }
            if (currentInfo.pid !== process.pid || currentInfo.instanceId !== instanceId) {
              return;
            }
            try {
              fsOps.unlinkSync(lockPath);
              return;
            } catch (err) {
              if (err?.code === 'ENOENT') {
                return;
              }
              if (TRANSIENT_FS_ERROR_CODES.has(err?.code) && relAttempt < 4) {
                sleepSync(retryDelayMs * (relAttempt + 1));
                continue;
              }
              throw err;
            }
          }
        },
      };
    } catch (err) {
      if (TRANSIENT_FS_ERROR_CODES.has(err?.code)) {
        sleepSync(retryDelayMs * (attempt + 1));
        continue;
      }
      if (err?.code !== 'EEXIST') {
        throw err;
      }

      const existingInfo = readLockInfo(lockPath, fsOps);
      if (!existingInfo.exists) {
        continue;
      }
      if (existingInfo.readBusy) {
        sleepSync(retryDelayMs * (attempt + 1));
        continue;
      }
      if (existingInfo.pid !== null && checkPidAlive(existingInfo.pid, existingInfo.execName)) {
        throw new Error(`Another feishu-agy-copilot instance is already running (PID ${existingInfo.pid})`);
      }

      // Stale or corrupt lockfile: remove under cleanup guard and retry atomic acquisition
      const cleanupOutcome = tryRemoveStaleLock(lockPath, checkPidAlive, fsOps);
      if (cleanupOutcome === 'busy') {
        sleepSync(retryDelayMs * (attempt + 1));
      }
    }
  }

  const finalInfo = readLockInfo(lockPath, fsOps);
  if (finalInfo.pid !== null && checkPidAlive(finalInfo.pid, finalInfo.execName)) {
    throw new Error(`Another feishu-agy-copilot instance is already running (PID ${finalInfo.pid})`);
  }
  throw new Error(`Failed to acquire single-instance lock at "${lockPath}"`);
}

export class SingleFlightQueue {
  constructor() {
    this._tail = Promise.resolve();
    this._pending = 0;
  }

  get pending() {
    return this._pending;
  }

  run(fn, { timeoutMs = 0 } = {}) {
    if (typeof fn !== 'function') {
      return Promise.reject(new TypeError('SingleFlightQueue.run requires a function'));
    }
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      return Promise.reject(
        new RangeError('SingleFlightQueue.run timeoutMs must be a finite non-negative number'),
      );
    }

    this._pending += 1;

    const execute = () => {
      const execPromise = Promise.resolve().then(() => fn());
      if (timeoutMs <= 0) {
        return execPromise;
      }

      let timer = null;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`SingleFlightQueue task timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      });

      return Promise.race([execPromise, timeoutPromise]).finally(() => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      });
    };

    const task = this._tail.then(execute, execute);

    this._tail = task.then(
      () => {},
      () => {},
    );

    return task.finally(() => {
      this._pending -= 1;
    });
  }
}
