import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveProjectPath } from '../types.mjs';

function verifyWindowsProcessMatch(pid, expectedExecName) {
  if (process.platform !== 'win32' || !expectedExecName) {
    return true;
  }
  try {
    const out = execFileSync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', timeout: 2000, windowsHide: true },
    ).trim();
    if (!out || out.startsWith('INFO:') || out.startsWith('信息:')) {
      return false;
    }
    const firstLine = out.split(/\r?\n/)[0] ?? '';
    const match = firstLine.match(/^"([^"]+)"/);
    if (!match) {
      return true;
    }
    return match[1].toLowerCase() === expectedExecName.toLowerCase();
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

function readLockInfo(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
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
    if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') {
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

function readLockPid(lockPath) {
  return readLockInfo(lockPath).pid;
}

function writeAtomicLockFile(lockPath, payload) {
  const tmpPath = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', flag: 'wx' });
  try {
    try {
      fs.linkSync(tmpPath, lockPath);
    } catch (err) {
      if (err?.code === 'EXDEV' || err?.code === 'EPERM' || err?.code === 'ENOSYS') {
        fs.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      } else {
        throw err;
      }
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup errors
    }
  }
}

function tryRemoveStaleLock(lockPath, isPidAliveFn) {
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
    writeAtomicLockFile(cleanupPath, cleanupPayload);
    acquiredCleanup = true;
  } catch (err) {
    if (err?.code !== 'EEXIST') {
      throw err;
    }
    const cleanupInfo = readLockInfo(cleanupPath);
    if (cleanupInfo.readBusy) {
      return;
    }
    const isExpired =
      cleanupInfo.startedAt !== null && Date.now() - cleanupInfo.startedAt > 5000;
    const ownerDead =
      !cleanupInfo.exists ||
      cleanupInfo.pid === null ||
      !isPidAliveFn(cleanupInfo.pid, cleanupInfo.execName);
    if (ownerDead || isExpired) {
      try {
        fs.unlinkSync(cleanupPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') {
          throw unlinkErr;
        }
      }
      try {
        writeAtomicLockFile(cleanupPath, cleanupPayload);
        acquiredCleanup = true;
      } catch (retryErr) {
        if (retryErr?.code !== 'EEXIST') {
          throw retryErr;
        }
        return;
      }
    } else {
      return;
    }
  }

  if (!acquiredCleanup) {
    return;
  }

  try {
    const currentInfo = readLockInfo(lockPath);
    if (!currentInfo.exists || currentInfo.readBusy) {
      return;
    }
    if (currentInfo.pid !== null && isPidAliveFn(currentInfo.pid, currentInfo.execName)) {
      throw new Error(`Another feishu-agy-copilot instance is already running (PID ${currentInfo.pid})`);
    }
    try {
      fs.unlinkSync(lockPath);
    } catch (unlinkErr) {
      if (unlinkErr?.code !== 'ENOENT') {
        throw unlinkErr;
      }
    }
  } finally {
    const cleanupInfo = readLockInfo(cleanupPath);
    if (cleanupInfo.pid === process.pid && cleanupInfo.instanceId === cleanupInstanceId) {
      try {
        fs.unlinkSync(cleanupPath);
      } catch {
        // Ignore cleanup release errors
      }
    }
  }
}

export function acquireSingleInstanceLock(
  lockPath = resolveProjectPath('data', 'copilot.lock'),
  { isPidAliveFn } = {},
) {
  const checkPidAlive =
    typeof isPidAliveFn === 'function' ? isPidAliveFn : defaultIsPidAlive;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const instanceId = crypto.randomUUID();
  const execName = path.basename(process.execPath);
  const payload = JSON.stringify({
    pid: process.pid,
    instanceId,
    execName,
    startedAt: Date.now(),
  });

  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      writeAtomicLockFile(lockPath, payload);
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
          const currentInfo = readLockInfo(lockPath);
          if (currentInfo.pid === process.pid && currentInfo.instanceId === instanceId) {
            try {
              fs.unlinkSync(lockPath);
            } catch (err) {
              if (err?.code !== 'ENOENT') {
                throw err;
              }
            }
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }

      const existingInfo = readLockInfo(lockPath);
      if (!existingInfo.exists || existingInfo.readBusy) {
        continue;
      }
      if (existingInfo.pid !== null && checkPidAlive(existingInfo.pid, existingInfo.execName)) {
        throw new Error(`Another feishu-agy-copilot instance is already running (PID ${existingInfo.pid})`);
      }

      // Stale or corrupt lockfile: remove under cleanup guard and retry atomic acquisition
      tryRemoveStaleLock(lockPath, checkPidAlive);
    }
  }

  const finalInfo = readLockInfo(lockPath);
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
