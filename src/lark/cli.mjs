import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DEFAULT_RESOURCE_DIR } from '../types.mjs';
import { FeishuFastPatcher } from './fast-patch.mjs';

function detectDefaultLarkCliExe() {
  if (process.platform !== 'win32') {
    return 'lark-cli';
  }
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli.exe'),
    path.join(
      process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
      'npm',
      'node_modules',
      '@larksuite',
      'cli',
      'bin',
      'lark-cli.exe'
    ),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

export const DEFAULT_LARK_CLI_EXE = detectDefaultLarkCliExe();

export function resolveLarkCliBin(preferredPath) {
  if (typeof preferredPath === 'string' && preferredPath.trim()) {
    return preferredPath.trim();
  }

  const envBin = process.env.LARK_CLI_BIN;
  if (typeof envBin === 'string' && envBin.trim()) {
    return envBin.trim();
  }

  if (process.platform === 'win32') {
    if (fs.existsSync(DEFAULT_LARK_CLI_EXE)) {
      return DEFAULT_LARK_CLI_EXE;
    }

    const pathEnv = process.env.PATH || process.env.Path || '';
    const dirs = pathEnv.split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
      const exeCandidate = path.join(dir, 'lark-cli.exe');
      if (fs.existsSync(exeCandidate)) {
        return exeCandidate;
      }
    }

    for (const dir of dirs) {
      const cmdCandidate = path.join(dir, 'lark-cli.cmd');
      if (fs.existsSync(cmdCandidate)) {
        const siblingExe = path.join(dir, 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli.exe');
        if (fs.existsSync(siblingExe)) {
          return siblingExe;
        }
        return cmdCandidate;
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
    // Fallback 1: parse lines from bottom up to recover JSON surrounded by warning/notice lines
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line || (!line.startsWith('{') && !line.startsWith('['))) continue;
      try {
        return JSON.parse(line);
      } catch {
        // continue searching upward
      }
    }

    // Fallback 2: extract first '{' to last '}' (or '[' to ']') for multi-line JSON with noisy prefix/suffix
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        // fall through
      }
    }

    const firstBracket = trimmed.indexOf('[');
    const lastBracket = trimmed.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket > firstBracket) {
      try {
        return JSON.parse(trimmed.slice(firstBracket, lastBracket + 1));
      } catch {
        // fall through
      }
    }

    return null;
  }
}

function hasNonEmptyError(errVal) {
  if (typeof errVal === 'string') return errVal.trim().length > 0;
  if (errVal && typeof errVal === 'object') return Object.keys(errVal).length > 0;
  return Boolean(errVal);
}

function extractError(data, stderr, exitCode, timedOut) {
  if (timedOut) {
    return { type: 'timeout', message: 'lark-cli command timed out', exitCode };
  }
  if (data && typeof data === 'object') {
    if (hasNonEmptyError(data.error)) {
      return typeof data.error === 'string' ? { type: 'cli_error', message: data.error } : data.error;
    }
    if (data.data && typeof data.data === 'object' && hasNonEmptyError(data.data.error)) {
      return typeof data.data.error === 'string'
        ? { type: 'cli_error', message: data.data.error }
        : data.data.error;
    }
  }
  const stderrJson = tryParseJson(stderr);
  if (stderrJson && typeof stderrJson === 'object' && hasNonEmptyError(stderrJson.error)) {
    return typeof stderrJson.error === 'string'
      ? { type: 'cli_error', message: stderrJson.error }
      : stderrJson.error;
  }
  const message = (stderr || '').trim() || `lark-cli exited with code ${exitCode}`;
  return { type: 'cli_error', message, exitCode };
}

export class LarkCli {
  constructor({
    binPath,
    spawnFn,
    cwd,
    appId = '',
    appSecret = '',
    fastPatcher = null,
    logger = null,
  } = {}) {
    this.binPath = resolveLarkCliBin(binPath);
    this.spawnFn = spawnFn || spawn;
    this._hasExplicitCwd = Boolean(cwd);
    this.cwd = cwd || process.cwd();
    this.logger = logger;
    this.fastPatcher = null;
    this.configureFastPatch({ appId, appSecret, fastPatcher });
  }

  configureFastPatch({ appId = '', appSecret = '', fastPatcher = null } = {}) {
    if (fastPatcher) {
      this.fastPatcher = fastPatcher;
      return this.fastPatcher;
    }
    if (appId && appSecret) {
      this.fastPatcher = new FeishuFastPatcher({
        appId,
        appSecret,
        logger: this.logger,
      });
      return this.fastPatcher;
    }
    this.fastPatcher = null;
    return null;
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
        const isWinBatchEinval =
          process.platform === 'win32' &&
          /\.(cmd|bat)$/i.test(this.binPath) &&
          err?.code === 'EINVAL';
        const message = isWinBatchEinval
          ? `Cannot execute Windows batch shim "${this.binPath}" with shell: false (EINVAL). Set LARK_CLI_BIN or install lark-cli.exe.`
          : err?.message || String(err);
        finish({
          ok: false,
          exitCode: -1,
          stdout: '',
          stderr: message,
          data: null,
          error: { type: 'spawn_error', message },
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
        const nestedError =
          data && typeof data === 'object' && data.data && typeof data.data === 'object'
            ? data.data.error
            : null;
        const ok =
          !timedOut &&
          exitCode === 0 &&
          !(data && typeof data === 'object' && data.ok === false) &&
          !hasNonEmptyError(data?.error) &&
          !hasNonEmptyError(nestedError);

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

  async sendInteractiveCard({ userId, card, idempotencyKey } = {}) {
    if (this.fastPatcher?.isEnabled?.()) {
      try {
        const fastRes = await this.fastPatcher.sendInteractiveCard({ userId, card, idempotencyKey });
        if (fastRes?.ok) {
          return fastRes;
        }
        this.logger?.warn?.(
          `[LarkCli] fast_http sendCard failed, falling back to lark-cli: ${fastRes?.error?.message || 'unknown error'}`
        );
      } catch (err) {
        const msg = this.fastPatcher?._sanitize?.(err?.message) || err?.message || 'unknown error';
        this.logger?.warn?.(
          `[LarkCli] fast_http sendCard error, falling back to lark-cli: ${msg}`
        );
      }
    }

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

  async sendPlainText({ userId, text, idempotencyKey } = {}) {
    if (this.fastPatcher?.isEnabled?.()) {
      try {
        const fastRes = await this.fastPatcher.sendPlainText({ userId, text, idempotencyKey });
        if (fastRes?.ok) {
          return fastRes;
        }
        this.logger?.warn?.(
          `[LarkCli] fast_http sendPlainText failed, falling back to lark-cli: ${fastRes?.error?.message || 'unknown error'}`
        );
      } catch (err) {
        const msg = this.fastPatcher?._sanitize?.(err?.message) || err?.message || 'unknown error';
        this.logger?.warn?.(
          `[LarkCli] fast_http sendPlainText error, falling back to lark-cli: ${msg}`
        );
      }
    }

    const args = [
      'im',
      '+messages-send',
      '--as',
      'bot',
      '--user-id',
      userId,
      '--msg-type',
      'text',
      '--content',
      '-',
      ...(idempotencyKey ? ['--idempotency-key', String(idempotencyKey).slice(0, 50)] : []),
    ];
    const stdin = JSON.stringify({ text: String(text ?? '') });
    return this.exec(args, { stdin });
  }

  async addMessageReaction({ messageId, emojiType = 'THINKING' } = {}) {
    const cleanMessageId =
      typeof messageId === 'string' ? messageId.trim() : String(messageId ?? '').trim();
    const cleanEmoji =
      typeof emojiType === 'string' ? emojiType.trim() : String(emojiType ?? '').trim();
    if (!cleanMessageId || !cleanEmoji) {
      return {
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: 'messageId and emojiType are required',
        data: null,
        reactionId: '',
        error: { type: 'validation_error', message: 'messageId and emojiType are required' },
      };
    }

    if (
      this.fastPatcher?.isEnabled?.() &&
      typeof this.fastPatcher.addMessageReaction === 'function'
    ) {
      try {
        const fastRes = await this.fastPatcher.addMessageReaction({
          messageId: cleanMessageId,
          emojiType: cleanEmoji,
        });
        if (fastRes?.ok) {
          return fastRes;
        }
        const rawErr = fastRes?.error?.message || 'unknown error';
        const msg = this.fastPatcher?._sanitize?.(rawErr) || rawErr;
        this.logger?.warn?.(
          `[LarkCli] fast_http addMessageReaction failed, falling back to lark-cli: ${msg}`
        );
      } catch (err) {
        const rawErr = err?.message || 'unknown error';
        const msg = this.fastPatcher?._sanitize?.(rawErr) || rawErr;
        this.logger?.warn?.(
          `[LarkCli] fast_http addMessageReaction error, falling back to lark-cli: ${msg}`
        );
      }
    }

    const args = [
      'im',
      'reactions',
      'create',
      '--as',
      'bot',
      '--message-id',
      cleanMessageId,
      '--data',
      '-',
      '--json',
    ];
    const stdin = JSON.stringify({ reaction_type: { emoji_type: cleanEmoji } });
    const res = await this.exec(args, { stdin, timeoutMs: 10000 });
    const reactionId =
      res?.data?.data?.reaction_id ||
      res?.data?.reaction_id ||
      '';
    return {
      ...res,
      reactionId: typeof reactionId === 'string' ? reactionId.trim() : '',
    };
  }

  async deleteMessageReaction({ messageId, reactionId } = {}) {
    const cleanMessageId =
      typeof messageId === 'string' ? messageId.trim() : String(messageId ?? '').trim();
    const cleanReactionId =
      typeof reactionId === 'string' ? reactionId.trim() : String(reactionId ?? '').trim();
    if (!cleanMessageId || !cleanReactionId) {
      return {
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: 'messageId and reactionId are required',
        data: null,
        error: { type: 'validation_error', message: 'messageId and reactionId are required' },
      };
    }

    if (
      this.fastPatcher?.isEnabled?.() &&
      typeof this.fastPatcher.deleteMessageReaction === 'function'
    ) {
      try {
        const fastRes = await this.fastPatcher.deleteMessageReaction({
          messageId: cleanMessageId,
          reactionId: cleanReactionId,
        });
        if (fastRes?.ok) {
          return fastRes;
        }
        const rawErr = fastRes?.error?.message || 'unknown error';
        const msg = this.fastPatcher?._sanitize?.(rawErr) || rawErr;
        this.logger?.warn?.(
          `[LarkCli] fast_http deleteMessageReaction failed, falling back to lark-cli: ${msg}`
        );
      } catch (err) {
        const rawErr = err?.message || 'unknown error';
        const msg = this.fastPatcher?._sanitize?.(rawErr) || rawErr;
        this.logger?.warn?.(
          `[LarkCli] fast_http deleteMessageReaction error, falling back to lark-cli: ${msg}`
        );
      }
    }

    const args = [
      'im',
      'reactions',
      'delete',
      '--as',
      'bot',
      '--message-id',
      cleanMessageId,
      '--reaction-id',
      cleanReactionId,
      '--json',
    ];
    return this.exec(args, { timeoutMs: 10000 });
  }

  async patchInteractiveCard({ messageId, card }) {
    if (this.fastPatcher?.isEnabled?.()) {
      try {
        const fastRes = await this.fastPatcher.patchInteractiveCard({ messageId, card });
        if (fastRes?.ok) {
          return fastRes;
        }
        this.logger?.warn?.(
          `[LarkCli] fast_http patchCard failed, falling back to lark-cli: ${fastRes?.error?.message || 'unknown error'}`
        );
      } catch (err) {
        const msg = this.fastPatcher?._sanitize?.(err?.message) || err?.message || 'unknown error';
        this.logger?.warn?.(
          `[LarkCli] fast_http patchCard error, falling back to lark-cli: ${msg}`
        );
      }
    }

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

  async mgetMessages({ messageIds, as = 'bot', downloadResources = false, cwd, maxAttachmentBytes } = {}) {
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      return {
        ok: true,
        exitCode: 0,
        stdout: '',
        stderr: '',
        data: { ok: true, data: { messages: [] } },
      };
    }

    const effectiveCwd =
      cwd || (this._hasExplicitCwd ? this.cwd : downloadResources ? DEFAULT_RESOURCE_DIR : this.cwd);
    if (
      as === 'bot' &&
      this.fastPatcher?.isEnabled?.() &&
      typeof this.fastPatcher.mgetMessages === 'function'
    ) {
      try {
        const fastRes = await this.fastPatcher.mgetMessages({
          messageIds,
          downloadResources,
          cwd: effectiveCwd,
          maxAttachmentBytes,
        });
        if (fastRes?.ok) {
          return fastRes;
        }
        const rawErr = fastRes?.error?.message || 'unknown error';
        const msg = this.fastPatcher?._sanitize?.(rawErr) || rawErr;
        this.logger?.warn?.(
          `[LarkCli] fast_http mgetMessages failed, falling back to lark-cli: ${msg}`
        );
      } catch (err) {
        const rawErr = err?.message || 'unknown error';
        const msg = this.fastPatcher?._sanitize?.(rawErr) || rawErr;
        this.logger?.warn?.(
          `[LarkCli] fast_http mgetMessages error, falling back to lark-cli: ${msg}`
        );
      }
    }

    const args = [
      'im',
      '+messages-mget',
      '--as',
      as,
      '--message-ids',
      messageIds.join(','),
      ...(downloadResources ? ['--download-resources'] : []),
      '--no-reactions',
      '--json',
    ];
    if (downloadResources && effectiveCwd && !cwd) {
      try {
        fs.mkdirSync(effectiveCwd, { recursive: true });
      } catch {
        // Non-fatal if cwd creation fails; exec will report if unreadable
      }
    }
    return this.exec(args, { cwd: cwd ?? (downloadResources ? effectiveCwd : undefined) });
  }

  listChatMessages({ chatId, userId, start, end, pageSize = 20, pageToken, noReactions = false, as = 'user' } = {}) {
    const args = [
      'im',
      '+chat-messages-list',
      '--as',
      as,
      ...(chatId ? ['--chat-id', chatId] : []),
      ...(!chatId && userId ? ['--user-id', userId] : []),
      '--order',
      'desc',
      '--page-size',
      String(pageSize),
      ...(pageToken ? ['--page-token', pageToken] : []),
      ...(start ? ['--start', start] : []),
      ...(end ? ['--end', end] : []),
      ...(noReactions ? ['--no-reactions'] : []),
      '--json',
    ];
    return this.exec(args);
  }

  searchUsers({ query, hasChatted = true, pageSize = 10 } = {}) {
    const args = [
      'contact',
      '+search-user',
      '--as',
      'user',
      '--query',
      String(query ?? ''),
      ...(hasChatted ? ['--has-chatted'] : []),
      '--page-size',
      String(pageSize),
      '--format',
      'json',
    ];
    return this.exec(args);
  }

  searchChats({
    query,
    disableSearchByUser = true,
    searchTypes = 'private,public_joined,external',
    pageSize = 10,
  } = {}) {
    const args = [
      'im',
      '+chat-search',
      '--as',
      'user',
      '--query',
      String(query ?? ''),
      ...(disableSearchByUser ? ['--disable-search-by-user'] : []),
      ...(searchTypes ? ['--search-types', searchTypes] : []),
      '--page-size',
      String(pageSize),
      '--format',
      'json',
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
