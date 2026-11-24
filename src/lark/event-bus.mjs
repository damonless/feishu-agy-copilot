import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { resolveLarkCliBin } from './cli.mjs';

export function parseNdjsonLine(line) {
  if (typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

const DEFAULT_BACKOFF_MS = [2000, 4000, 8000, 16000, 30000];

export class LarkEventBus extends EventEmitter {
  constructor({
    larkCli,
    binPath,
    spawnFn,
    cwd,
    logger,
    backoffMs = DEFAULT_BACKOFF_MS,
  } = {}) {
    super();
    this.binPath = larkCli?.binPath || resolveLarkCliBin(binPath);
    this.spawnFn = spawnFn || larkCli?.spawnFn || spawn;
    this.cwd = cwd || larkCli?.cwd || process.cwd();
    this.logger = logger || console;
    this.backoffMs = Array.isArray(backoffMs) && backoffMs.length > 0 ? backoffMs : DEFAULT_BACKOFF_MS;
    this.stopping = false;
    this.started = false;
    this.consumers = new Map();
  }

  start() {
    if (this.started && !this.stopping) {
      return;
    }
    this.stopping = false;
    this.started = true;
    this.#spawnConsumer('im.message.receive_v1', 'message');
    this.#spawnConsumer('card.action.trigger', 'card_action');
  }

  #spawnConsumer(eventKey, emitName, attempt = 0) {
    if (this.stopping) return;

    const existing = this.consumers.get(eventKey);
    if (existing?.restartTimer) {
      clearTimeout(existing.restartTimer);
    }

    const state = {
      eventKey,
      emitName,
      attempt,
      child: null,
      ready: false,
      restartTimer: null,
      closePromise: null,
    };
    this.consumers.set(eventKey, state);

    const args = ['event', 'consume', eventKey, '--as', 'bot'];
    let child;
    try {
      child = this.spawnFn(this.binPath, args, {
        shell: false,
        windowsHide: true,
        cwd: this.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.logger.error?.(`[LarkEventBus] failed to spawn ${eventKey}:`, err?.message || err);
      this.#scheduleRestart(state);
      return;
    }

    state.child = child;
    // CRITICAL INVARIANT: Keep stdin open! Do NOT call child.stdin.end() while running,
    // because stdin EOF immediately causes `lark-cli event consume` to exit.
    child.stdin?.on('error', () => {
      // Ignore EPIPE when child exits unexpectedly
    });

    let stdoutBuffer = '';
    const stdoutDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk) => {
      stdoutBuffer += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
      let newlineIdx;
      while ((newlineIdx = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, newlineIdx);
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        const parsed = parseNdjsonLine(line);
        if (parsed !== null) {
          this.emit(emitName, parsed);
        }
      }
    });

    let stderrBuffer = '';
    const stderrDecoder = new StringDecoder('utf8');
    const handleStderrLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      if (line.includes('[event] ready')) {
        state.ready = true;
        state.attempt = 0;
        this.logger.info?.(`[LarkEventBus] ${line}`);
        this.emit('ready', { eventKey, emitName });
      } else if (line.includes('[event] exited')) {
        this.logger.info?.(`[LarkEventBus] ${line}`);
      } else {
        this.logger.warn?.(`[LarkEventBus][${eventKey}] ${line}`);
      }
    };

    child.stderr?.on('data', (chunk) => {
      stderrBuffer += Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk);
      let newlineIdx;
      while ((newlineIdx = stderrBuffer.indexOf('\n')) !== -1) {
        const line = stderrBuffer.slice(0, newlineIdx);
        stderrBuffer = stderrBuffer.slice(newlineIdx + 1);
        handleStderrLine(line);
      }
    });

    state.closePromise = new Promise((resolve) => {
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };

      child.on('error', (err) => {
        this.logger.error?.(`[LarkEventBus][${eventKey}] child error:`, err?.message || err);
      });

      child.on('close', (code, signal) => {
        stdoutBuffer += stdoutDecoder.end();
        if (stdoutBuffer.trim()) {
          for (const line of stdoutBuffer.split('\n')) {
            const parsed = parseNdjsonLine(line);
            if (parsed !== null) {
              this.emit(emitName, parsed);
            }
          }
          stdoutBuffer = '';
        }
        stderrBuffer += stderrDecoder.end();
        if (stderrBuffer.trim()) {
          for (const line of stderrBuffer.split('\n')) {
            handleStderrLine(line);
          }
          stderrBuffer = '';
        }

        const isCurrentState = this.consumers.get(eventKey) === state;
        if (state.child === child) {
          state.child = null;
          state.ready = false;
        }
        done();

        this.emit('consumer_exit', { eventKey, code, signal, stopping: this.stopping });
        if (!this.stopping && isCurrentState) {
          this.logger.warn?.(
            `[LarkEventBus] ${eventKey} exited unexpectedly (code=${code}, signal=${signal}); scheduling restart`
          );
          this.#scheduleRestart(state);
        }
      });
    });
  }

  #scheduleRestart(state) {
    if (this.stopping) return;
    const idx = Math.min(state.attempt, this.backoffMs.length - 1);
    const delayMs = this.backoffMs[idx];
    const nextAttempt = state.attempt + 1;
    state.restartTimer = setTimeout(() => {
      state.restartTimer = null;
      if (!this.stopping) {
        this.#spawnConsumer(state.eventKey, state.emitName, nextAttempt);
      }
    }, delayMs);
    if (typeof state.restartTimer.unref === 'function') {
      state.restartTimer.unref();
    }
  }

  async stop() {
    this.stopping = true;
    this.started = false;

    const closePromises = [];
    for (const state of this.consumers.values()) {
      if (state.restartTimer) {
        clearTimeout(state.restartTimer);
        state.restartTimer = null;
      }
      const child = state.child;
      if (child) {
        try {
          child.stdin?.end();
        } catch {
          // ignore stdin end errors
        }
        if (state.closePromise) {
          closePromises.push(
            Promise.race([
              state.closePromise,
              new Promise((resolve) => {
                const t = setTimeout(() => {
                  if (state.child === child) {
                    try {
                      child.kill();
                    } catch {
                      // ignore graceful SIGTERM errors
                    }
                  }
                  resolve();
                }, 3000);
                if (typeof t.unref === 'function') t.unref();
              }),
            ])
          );
        }
      }
    }

    await Promise.all(closePromises);
  }
}
