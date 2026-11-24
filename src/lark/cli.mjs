import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const DEFAULT_LARK_CLI_EXE =
  'C:\\Users\\Administrator\\AppData\\Local\\NodeJS\\node-v22.23.3-win-x64\\node_modules\\@larksuite\\cli\\bin\\lark-cli.exe';

export function resolveLarkCliBin(preferredPath) {
  if (typeof preferredPath === 'string' && preferredPath.trim()) {
    return preferredPath.trim();
  }

  if (process.platform === 'win32') {
    if (fs.existsSync(DEFAULT_LARK_CLI_EXE)) {
      return DEFAULT_LARK_CLI_EXE;
    }

    const pathEnv = process.env.PATH || process.env.Path || '';
    const dirs = pathEnv.split(path.delimiter).filter(Boolean);
    for (const candidateName of ['lark-cli.exe', 'lark-cli.cmd']) {
      for (const dir of dirs) {
        const candidate = path.join(dir, candidateName);
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }

    return 'lark-cli.exe';
  }

  return 'lark-cli';
}

function tryParseJson(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function extractError(data, stderr, exitCode, timedOut) {
  if (timedOut) {
    return { type: 'timeout', message: 'lark-cli command timed out', exitCode };
  }
  if (data && typeof data === 'object' && data.error) {
    return data.error;
  }
  const stderrJson = tryParseJson(stderr);
  if (stderrJson && typeof stderrJson === 'object' && stderrJson.error) {
    return stderrJson.error;
  }
  const message = (stderr || '').trim() || `lark-cli exited with code ${exitCode}`;
  return { type: 'cli_error', message, exitCode };
}

export class LarkCli {
  constructor({ binPath, spawnFn, cwd } = {}) {
    this.binPath = resolveLarkCliBin(binPath);
    this.spawnFn = spawnFn || spawn;
    this.cwd = cwd || process.cwd();
  }

  exec(args, { stdin, timeoutMs = 30000, cwd } = {}) {
    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let timer = null;
      let forceKillTimer = null;
      const stdoutChunks = [];
      const stderrChunks = [];

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        resolve(result);
      };

      let child;
      try {
        child = this.spawnFn(this.binPath, args, {
          shell: false,
          windowsHide: true,
          cwd: cwd || this.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        finish({
          ok: false,
          exitCode: -1,
          stdout: '',
          stderr: err?.message || String(err),
          data: null,
          error: { type: 'spawn_error', message: err?.message || String(err) },
        });
        return;
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          try {
            child.kill();
          } catch {
            // ignore kill errors
          }
          forceKillTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore force kill errors
            }
            const stdout = Buffer.concat(stdoutChunks).toString('utf8');
            const stderr = Buffer.concat(stderrChunks).toString('utf8');
            const data = tryParseJson(stdout);
            finish({
              ok: false,
              exitCode: -1,
              stdout,
              stderr,
              data,
              timedOut: true,
              error: extractError(data, stderr, -1, true),
            });
          }, 2000);
          if (typeof forceKillTimer.unref === 'function') {
            forceKillTimer.unref();
          }
        }, timeoutMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      }

      child.stdout?.on('data', (chunk) => {
        stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      });

      child.stderr?.on('data', (chunk) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      });

      child.stdin?.on('error', () => {
        // Ignore EPIPE if process exits before reading stdin
      });

      if (child.stdin) {
        if (stdin !== undefined && stdin !== null) {
          child.stdin.write(typeof stdin === 'string' ? stdin : String(stdin));
        }
        child.stdin.end();
      }

      child.on('error', (err) => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8') || err?.message || String(err);
        const data = tryParseJson(stdout);
        finish({
          ok: false,
          exitCode: -1,
          stdout,
          stderr,
          data,
          error: { type: 'spawn_error', message: err?.message || String(err) },
        });
      });

      child.on('close', (code) => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        const data = tryParseJson(stdout);
        const exitCode = code ?? (timedOut ? -1 : 1);
        const ok =
          !timedOut &&
          exitCode === 0 &&
          !(data && typeof data === 'object' && data.ok === false);

        const result = {
          ok,
          exitCode,
          stdout,
          stderr,
          data,
        };
        if (timedOut) {
          result.timedOut = true;
        }
        if (!ok) {
          result.error = extractError(data, stderr, exitCode, timedOut);
        }
        finish(result);
      });
    });
  }

  sendInteractiveCard({ userId, card, idempotencyKey }) {
    const args = [
      'im',
      '+messages-send',
      '--as',
      'bot',
      '--user-id',
      userId,
      '--msg-type',
      'interactive',
      '--content',
      '-',
      ...(idempotencyKey ? ['--idempotency-key', String(idempotencyKey).slice(0, 50)] : []),
    ];
    const stdin = typeof card === 'string' ? card : JSON.stringify(card);
    return this.exec(args, { stdin });
  }

  patchInteractiveCard({ messageId, card }) {
    const args = [
      'im',
      'messages',
      'patch',
      '--as',
      'bot',
      '--message-id',
      messageId,
      '--data',
      '-',
    ];
    const content = typeof card === 'string' ? card : JSON.stringify(card);
    return this.exec(args, { stdin: JSON.stringify({ content }) });
  }

  mgetMessages({ messageIds, as = 'bot', downloadResources = false, cwd } = {}) {
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      return Promise.resolve({
        ok: true,
        exitCode: 0,
        stdout: '',
        stderr: '',
        data: { ok: true, data: { messages: [] } },
      });
    }
    const args = [
      'im',
      '+messages-mget',
      '--as',
      as,
      '--message-ids',
      messageIds.join(','),
      ...(downloadResources ? ['--download-resources'] : []),
      '--json',
    ];
    return this.exec(args, { cwd });
  }

  listChatMessages({ chatId, start, end, pageSize = 20, as = 'user' }) {
    const args = [
      'im',
      '+chat-messages-list',
      '--as',
      as,
      '--chat-id',
      chatId,
      '--order',
      'desc',
      '--page-size',
      String(pageSize),
      ...(start ? ['--start', start] : []),
      ...(end ? ['--end', end] : []),
      '--json',
    ];
    return this.exec(args);
  }

  listFlags({ pageToken, pageSize = 50 } = {}) {
    const args = [
      'im',
      '+flag-list',
      '--as',
      'user',
      '--page-size',
      String(pageSize),
      ...(pageToken ? ['--page-token', pageToken] : []),
      '--json',
    ];
    return this.exec(args);
  }

  fetchDoc({ url }) {
    const args = ['docs', '+fetch', '--as', 'user', '--doc', url, '--doc-format', 'markdown'];
    return this.exec(args);
  }

  createTask({ assignee, summary, description, due, idempotencyKey, tasklistId, data }) {
    const args = [
      'task',
      '+create',
      '--as',
      'user',
      '--assignee',
      assignee,
      '--summary',
      summary,
      ...(description ? ['--description', description] : []),
      ...(due ? ['--due', due] : []),
      ...(tasklistId ? ['--tasklist-id', tasklistId] : []),
      ...(idempotencyKey ? ['--idempotency-key', String(idempotencyKey).slice(0, 50)] : []),
      ...(data ? ['--data', typeof data === 'string' ? data : JSON.stringify(data)] : []),
      '--json',
    ];
    return this.exec(args);
  }

  authStatus() {
    return this.exec(['auth', 'status', '--json', '--verify']);
  }
}
