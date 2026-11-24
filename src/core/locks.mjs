import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveProjectPath } from '../types.mjs';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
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
    return { pid, startedAt };
  } catch {
    return { pid: null, startedAt: null };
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

function tryRemoveStaleLock(lockPath) {
  const cleanupPath = `${lockPath}.cleanup`;
  const cleanupPayload = JSON.stringify({
    pid: process.pid,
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
    const isExpired =
      cleanupInfo.startedAt !== null && Date.now() - cleanupInfo.startedAt > 5000;
    const ownerDead = cleanupInfo.pid === null || !isPidAlive(cleanupInfo.pid);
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
    const currentPid = readLockPid(lockPath);
    if (currentPid !== null && isPidAlive(currentPid)) {
      throw new Error(`Another feishu-agy-copilot instance is already running (PID ${currentPid})`);
    }
    try {
      fs.unlinkSync(lockPath);
    } catch (unlinkErr) {
      if (unlinkErr?.code !== 'ENOENT') {
        throw unlinkErr;
      }
    }
  } finally {
    if (readLockPid(cleanupPath) === process.pid) {
      try {
        fs.unlinkSync(cleanupPath);
      } catch {
        // Ignore cleanup release errors
      }
    }
  }
}

export function acquireSingleInstanceLock(lockPath = resolveProjectPath('data', 'copilot.lock')) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const payload = JSON.stringify({
    pid: process.pid,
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
        release() {
          if (released) {
            return;
          }
          released = true;
          const currentPid = readLockPid(lockPath);
          if (currentPid === process.pid) {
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

      const existingPid = readLockPid(lockPath);
      if (existingPid !== null && isPidAlive(existingPid)) {
        throw new Error(`Another feishu-agy-copilot instance is already running (PID ${existingPid})`);
      }

      // Stale or corrupt lockfile: remove under cleanup guard and retry atomic acquisition
      tryRemoveStaleLock(lockPath);
    }
  }

  const finalPid = readLockPid(lockPath);
  if (finalPid !== null && isPidAlive(finalPid)) {
    throw new Error(`Another feishu-agy-copilot instance is already running (PID ${finalPid})`);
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

  run(fn) {
    if (typeof fn !== 'function') {
      return Promise.reject(new TypeError('SingleFlightQueue.run requires a function'));
    }

    this._pending += 1;
    const task = this._tail.then(
      () => fn(),
      () => fn(),
    );

    this._tail = task.then(
      () => {},
      () => {},
    );

    return task.finally(() => {
      this._pending -= 1;
    });
  }
}
