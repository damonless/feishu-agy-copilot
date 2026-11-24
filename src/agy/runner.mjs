import { spawn } from 'node:child_process';
import { resolveProjectPath } from '../types.mjs';
import { sanitizeExternalDraft } from './prompts.mjs';

export const DEFAULT_AGY_BIN = 'C:\\Users\\Administrator\\AppData\\Local\\agy\\bin\\agy.exe';

export class DeniedActionsError extends Error {
  constructor(deniedActions) {
    const summary = deniedActions
      .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
      .join(', ');
    super(`agy reported denied_actions (${deniedActions.length}): ${summary}`);
    this.name = 'DeniedActionsError';
    this.deniedActions = deniedActions;
  }
}

function isNonEmptyObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length > 0;
}

function tryParseJsonString(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    const fenced = trimmed.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
    if (fenced) {
      try {
        const parsed = JSON.parse(fenced[1].trim());
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function parseResultEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Invalid agy result envelope: expected non-null object');
  }

  if (Array.isArray(envelope.denied_actions) && envelope.denied_actions.length > 0) {
    throw new DeniedActionsError(envelope.denied_actions);
  }

  if (envelope.status !== 'SUCCESS') {
    const detail = envelope.error || envelope.message || envelope.response || '';
    throw new Error(
      `agy execution failed with status "${String(envelope.status)}"${detail ? `: ${String(detail).slice(0, 300)}` : ''}`
    );
  }

  let structured = null;
  if (isNonEmptyObject(envelope.structured_output)) {
    structured = envelope.structured_output;
  } else if (typeof envelope.structured_output === 'string') {
    structured = tryParseJsonString(envelope.structured_output);
  }

  if (!structured) {
    if (isNonEmptyObject(envelope.response)) {
      structured = envelope.response;
    } else if (typeof envelope.response === 'string') {
      structured = tryParseJsonString(envelope.response);
    }
  }

  if (!structured || !isNonEmptyObject(structured)) {
    throw new Error('agy result envelope contained empty structured_output and unparseable/empty response');
  }

  return {
    conversationId: envelope.conversation_id ?? envelope.conversationId ?? null,
    structured,
    usage: envelope.usage ?? null,
    durationSeconds: envelope.duration_seconds ?? envelope.durationSeconds ?? null,
  };
}

export class AgyRunner {
  constructor({
    agyBin = DEFAULT_AGY_BIN,
    spawnFn = spawn,
    triageSchemaPath = resolveProjectPath('schemas', 'triage.schema.json'),
    codeQaSchemaPath = resolveProjectPath('schemas', 'code-qa.schema.json'),
    triageModel = 'gemini-3.8-flash-low',
    codeQaModel = 'claude-sonnet-5-5-medium',
    triageMode = 'stream',
    recycleAfterTurns = 10,
    triageTimeoutMs = 90000,
    codeQaTimeoutMs = 180000,
  } = {}) {
    this.agyBin = agyBin;
    this.spawnFn = spawnFn;
    this.triageSchemaPath = triageSchemaPath;
    this.codeQaSchemaPath = codeQaSchemaPath;
    this.triageModel = triageModel;
    this.codeQaModel = codeQaModel;
    this.triageMode = triageMode;
    this.recycleAfterTurns = Math.max(1, Number(recycleAfterTurns) || 10);
    this.triageTimeoutMs = triageTimeoutMs;
    this.codeQaTimeoutMs = codeQaTimeoutMs;

    this._streamWorker = null;
    this._streamQueue = Promise.resolve();
    this._activeOneShots = new Set();
    this._disposed = false;
  }

  async triage(prompt) {
    if (this._disposed) {
      throw new Error('AgyRunner has been disposed');
    }

    if (this.triageMode === 'stream') {
      const task = this._streamQueue.then(async () => {
        if (this._disposed) {
          throw new Error('AgyRunner has been disposed');
        }
        try {
          return await this._triageViaStream(prompt);
        } catch (err) {
          this._closeStreamWorker();
          if (this._disposed || err instanceof DeniedActionsError) {
            throw err;
          }
          return this.runOneShot({
            prompt,
            model: this.triageModel,
            schemaPath: this.triageSchemaPath,
            timeoutMs: this.triageTimeoutMs,
          });
        }
      });
      this._streamQueue = task.catch(() => {});
      return task;
    }

    return this.runOneShot({
      prompt,
      model: this.triageModel,
      schemaPath: this.triageSchemaPath,
      timeoutMs: this.triageTimeoutMs,
    });
  }

  _ensureStreamWorker() {
    if (this._streamWorker && !this._streamWorker.closed) {
      return this._streamWorker;
    }

    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      this.triageModel,
      '--mode',
      'plan',
      '--sandbox',
      '--json-schema',
      this.triageSchemaPath,
    ];

    const child = this.spawnFn(this.agyBin, args, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const worker = {
      child,
      turns: 0,
      closed: false,
      stdoutBuffer: '',
      stderrTail: '',
      pendingTurn: null,
    };

    const rejectPending = (err) => {
      if (worker.pendingTurn) {
        const pending = worker.pendingTurn;
        worker.pendingTurn = null;
        clearTimeout(pending.timer);
        pending.reject(err);
      }
    };

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!obj || typeof obj !== 'object') {
        return;
      }
      if (obj.event === 'result') {
        if (worker.pendingTurn) {
          const pending = worker.pendingTurn;
          worker.pendingTurn = null;
          clearTimeout(pending.timer);
          try {
            const parsed = parseResultEnvelope(obj.result);
            pending.resolve(parsed);
          } catch (err) {
            pending.reject(err);
          }
        }
      } else if (obj.event === 'error' && worker.pendingTurn) {
        const msg = obj.message || obj.error || JSON.stringify(obj);
        rejectPending(new Error(`agy stream worker error event: ${msg}`));
      }
    };

    const flushBuffer = (flushRemainder = false) => {
      let newlineIdx;
      while ((newlineIdx = worker.stdoutBuffer.indexOf('\n')) !== -1) {
        const line = worker.stdoutBuffer.slice(0, newlineIdx);
        worker.stdoutBuffer = worker.stdoutBuffer.slice(newlineIdx + 1);
        processLine(line);
      }
      if (flushRemainder && worker.stdoutBuffer.trim()) {
        const tail = worker.stdoutBuffer;
        worker.stdoutBuffer = '';
        processLine(tail);
      }
    };

    child.stdout?.on('data', (chunk) => {
      worker.stdoutBuffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      flushBuffer(false);
    });

    child.stderr?.on('data', (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      worker.stderrTail = (worker.stderrTail + text).slice(-4096);
    });

    child.on('error', (err) => {
      worker.closed = true;
      if (this._streamWorker === worker) {
        this._streamWorker = null;
      }
      rejectPending(err);
    });

    child.stdin?.on?.('error', (err) => {
      worker.closed = true;
      if (this._streamWorker === worker) {
        this._streamWorker = null;
      }
      rejectPending(err);
    });

    child.on('close', (code, signal) => {
      flushBuffer(true);
      worker.closed = true;
      if (this._streamWorker === worker) {
        this._streamWorker = null;
      }
      rejectPending(
        new Error(
          `agy stream worker closed unexpectedly (code=${code}, signal=${signal})${worker.stderrTail ? `: ${worker.stderrTail.trim()}` : ''}`
        )
      );
    });

    this._streamWorker = worker;
    return worker;
  }

  _closeStreamWorker({ killIfPending = false } = {}) {
    const worker = this._streamWorker;
    if (!worker) {
      return;
    }
    this._streamWorker = null;
    worker.closed = true;
    const hadPending = Boolean(worker.pendingTurn);
    if (worker.pendingTurn) {
      const pending = worker.pendingTurn;
      worker.pendingTurn = null;
      clearTimeout(pending.timer);
      pending.reject(new Error('agy stream worker closed'));
    }
    try {
      if (worker.child?.stdin && !worker.child.stdin.destroyed && !worker.child.stdin.writableEnded) {
        worker.child.stdin.end();
      }
    } catch {
      // Ignore close errors
    }
    if (killIfPending && hadPending) {
      try {
        worker.child?.kill?.();
      } catch {
        // Ignore kill errors
      }
    }
  }

  async _triageViaStream(prompt) {
    const worker = this._ensureStreamWorker();

    const result = await new Promise((resolve, reject) => {
      if (!worker.child?.stdin || worker.child.stdin.destroyed || worker.child.stdin.writableEnded) {
        reject(new Error('agy stream worker stdin is not writable'));
        return;
      }

      const timer = setTimeout(() => {
        if (worker.pendingTurn) {
          worker.pendingTurn = null;
        }
        try {
          worker.child?.kill?.();
        } catch {
          // Ignore kill errors
        }
        this._closeStreamWorker();
        reject(new Error(`agy stream worker timed out after ${this.triageTimeoutMs}ms`));
      }, this.triageTimeoutMs);

      worker.pendingTurn = { resolve, reject, timer };

      try {
        const payload = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
        worker.child.stdin.write(payload, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        worker.pendingTurn = null;
        reject(err);
      }
    });

    worker.turns += 1;
    if (worker.turns >= this.recycleAfterTurns) {
      this._closeStreamWorker();
    }

    return result;
  }

  async runOneShot({ prompt, model, schemaPath, addDir, conversationId, timeoutMs } = {}) {
    if (this._disposed) {
      throw new Error('AgyRunner has been disposed');
    }

    const effectiveModel = model || this.triageModel;
    const effectiveSchema = schemaPath || this.triageSchemaPath;
    const effectiveTimeout = timeoutMs ?? this.codeQaTimeoutMs;

    const args = [
      '-p',
      prompt,
      '--model',
      effectiveModel,
      '--mode',
      'plan',
      '--sandbox',
      ...(addDir ? ['--add-dir', addDir] : []),
      ...(conversationId ? ['--conversation', conversationId] : []),
      '--output-format',
      'json',
      '--json-schema',
      effectiveSchema,
    ];

    return new Promise((resolve, reject) => {
      const child = this.spawnFn(this.agyBin, args, {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let settled = false;
      let timer = null;

      const entry = {
        child,
        abort: () => {
          try {
            child.kill?.();
          } catch {
            // Ignore kill errors
          }
          finishErr(new Error('AgyRunner has been disposed'));
        },
      };
      this._activeOneShots.add(entry);

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        this._activeOneShots.delete(entry);
        if (timer) clearTimeout(timer);
        reject(err);
      };

      const finishOk = (val) => {
        if (settled) return;
        settled = true;
        this._activeOneShots.delete(entry);
        if (timer) clearTimeout(timer);
        resolve(val);
      };

      timer = setTimeout(() => {
        try {
          child.kill?.();
        } catch {
          // Ignore kill errors
        }
        finishErr(new Error(`agy one-shot timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);

      child.stdout?.on('data', (chunk) => {
        stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      });

      child.stderr?.on('data', (chunk) => {
        stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      });

      child.on('error', (err) => {
        finishErr(err);
      });

      child.stdin?.on?.('error', () => {
        // Ignore EPIPE when child exits early before stdin.end()
      });

      child.on('close', (code) => {
        if (settled) return;
        const trimmed = stdout.trim();
        if (code !== 0) {
          finishErr(
            new Error(
              `agy one-shot exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : trimmed ? `: ${trimmed.slice(0, 300)}` : ''}`
            )
          );
          return;
        }
        if (!trimmed) {
          finishErr(new Error('agy one-shot returned empty stdout'));
          return;
        }
        try {
          const envelope = JSON.parse(trimmed);
          const parsed = parseResultEnvelope(envelope);
          finishOk(parsed);
        } catch (err) {
          finishErr(err);
        }
      });

      try {
        if (child.stdin && typeof child.stdin.end === 'function') {
          child.stdin.end();
        }
      } catch {
        // Ignore stdin end errors
      }
    });
  }

  async analyzeCode({ repoPath, prompt, conversationId, model, timeoutMs } = {}) {
    const result = await this.runOneShot({
      prompt,
      model: model || this.codeQaModel,
      schemaPath: this.codeQaSchemaPath,
      addDir: repoPath,
      conversationId,
      timeoutMs: timeoutMs ?? this.codeQaTimeoutMs,
    });

    if (result?.structured) {
      result.structured.external_reply_draft = sanitizeExternalDraft(
        result.structured.external_reply_draft ?? ''
      );
    }

    return result;
  }

  dispose() {
    this._disposed = true;
    this._closeStreamWorker({ killIfPending: true });
    for (const entry of [...this._activeOneShots]) {
      entry.abort();
    }
  }
}
