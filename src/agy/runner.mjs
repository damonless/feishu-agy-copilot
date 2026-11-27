import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { resolveProjectPath } from '../types.mjs';
import { sanitizeExternalDraft } from './prompts.mjs';

export const DEFAULT_AGY_BIN =
  process.platform === 'win32'
    ? path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
        'agy',
        'bin',
        'agy.exe'
      )
    : 'agy';

export const CODE_QA_READONLY_SETTINGS = JSON.stringify({
  permissions: {
    allow: [
      'mcp(codegraph_codegraph/codegraph_explore)',
      'mcp(evo-kernel/evo_search)',
      'mcp(evo-kernel/evo_inspect)',
    ],
    deny: [
      'command(*)',
      'write_file(*)',
      'mcp(evo-kernel/evo_propose)',
      'mcp(evo-kernel/evo_compact)',
      'mcp(evo-kernel/evo_run)',
      'execute_url(*)',
      'download_url(*)',
      'read_url(*)',
    ],
  },
});

export const CODE_QA_CROSS_BRANCH_SETTINGS = JSON.stringify({
  permissions: {
    deny: [
      'command(*)',
      'write_file(*)',
      'mcp(codegraph_codegraph/*)',
      'mcp(evo-kernel/*)',
      'execute_url(*)',
      'download_url(*)',
      'read_url(*)',
    ],
  },
});

const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_TAIL = 16384;
const VALID_STREAM_MODES = new Set(['stream', 'oneshot']);

function normalizeStreamMode(value, fallback = 'stream') {
  if (typeof value !== 'string') {
    return fallback;
  }
  const trimmed = value.trim();
  return VALID_STREAM_MODES.has(trimmed) ? trimmed : fallback;
}

function normalizePositiveInt(value, fallback = 10) {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : fallback;
}

const TRANSIENT_STARTUP_ERROR_PATTERNS = [
  /failed to start conversation:\s*backend returned an empty conversation id/i,
  /its database was initialized by another opener/i,
  /trajectory db schema init:\s*database is locked/i,
];

export function isTransientStartupError(err) {
  if (
    !err ||
    err instanceof DeniedActionsError ||
    err instanceof AgyTimeoutError ||
    err instanceof AgyCancelledError ||
    err?.isTimeout ||
    err?.isCancelled
  ) {
    return false;
  }
  const msg = typeof err === 'string' ? err : String(err?.message ?? '');
  if (!msg || /disposed/i.test(msg)) {
    return false;
  }
  return TRANSIENT_STARTUP_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
}

function normalizeAddDirs(addDir, addDirs) {
  const rawList = [addDir, ...(Array.isArray(addDirs) ? addDirs : [])];
  const seen = new Set();
  const result = [];
  const isWin = process.platform === 'win32';
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    let normalized = path.normalize(trimmed);
    const root = path.parse(normalized).root;
    while (
      normalized.length > root.length &&
      (normalized.endsWith('\\') || normalized.endsWith('/'))
    ) {
      normalized = normalized.slice(0, -1);
    }
    const key = isWin ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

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

export class AgyTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AgyTimeoutError';
    this.isTimeout = true;
  }
}

export class AgyCancelledError extends Error {
  constructor(message = 'agy execution cancelled') {
    super(message);
    this.name = 'AgyCancelledError';
    this.isCancelled = true;
  }
}

function firstNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim() !== '') {
      return val.trim();
    }
  }
  return '';
}

function extractTargetFromArgs(args) {
  if (!args || typeof args !== 'object') {
    return '';
  }
  return firstNonEmptyString(
    args.target,
    args.Path,
    args.path,
    args.file_path,
    args.filePath,
    args.file,
    args.AbsolutePath,
    args.TargetFile,
    args.query,
    args.Pattern,
    args.pattern,
    args.SearchPath
  );
}

function extractStreamProgress(obj) {
  if (!obj || typeof obj !== 'object') {
    return null;
  }

  const step = obj.step && typeof obj.step === 'object' ? obj.step : null;
  let toolBlock = null;
  const msgContent = obj.message?.content ?? obj.content;
  if (Array.isArray(msgContent)) {
    toolBlock = msgContent.find(
      (item) =>
        item &&
        typeof item === 'object' &&
        (item.type === 'tool_use' || item.type === 'tool_call')
    );
  }

  const isProgressEvent =
    obj.event === 'step_update' ||
    obj.type === 'step_update' ||
    obj.event === 'tool_use' ||
    obj.type === 'tool_use' ||
    obj.event === 'tool_call' ||
    obj.type === 'tool_call' ||
    Boolean(step) ||
    Boolean(toolBlock);

  if (!isProgressEvent) {
    return null;
  }

  const toolName = firstNonEmptyString(
    obj.toolName,
    obj.tool_name,
    obj.tool,
    obj.name,
    step?.toolName,
    step?.tool_name,
    step?.tool,
    step?.name,
    toolBlock?.name,
    toolBlock?.tool_name,
    toolBlock?.tool
  );

  const args =
    step?.input ||
    step?.arguments ||
    step?.args ||
    obj.input ||
    obj.arguments ||
    obj.args ||
    toolBlock?.input ||
    toolBlock?.arguments ||
    toolBlock?.args;

  const target = firstNonEmptyString(
    obj.target,
    step?.target,
    step?.path,
    step?.file,
    extractTargetFromArgs(args)
  );

  const stage = firstNonEmptyString(
    obj.stage,
    step?.stage,
    obj.status,
    step?.status,
    step?.type,
    obj.event,
    obj.type,
    toolName ? 'tool_call' : 'step_update'
  );

  return { stage, toolName, target };
}

export function killProcessTree(
  child,
  { spawnFn = spawn, platform = process.platform, useTaskkill = true } = {}
) {
  if (!child) {
    return;
  }
  try {
    child.kill?.();
  } catch {
    // Ignore kill errors
  }

  const pid = child.pid;
  if (
    useTaskkill &&
    platform === 'win32' &&
    typeof pid === 'number' &&
    Number.isInteger(pid) &&
    pid > 0 &&
    typeof spawnFn === 'function'
  ) {
    try {
      const killer = spawnFn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      killer?.unref?.();
    } catch {
      // Ignore taskkill errors
    }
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

function isCommandDenialItem(item) {
  if (typeof item === 'string') {
    return /^(bash|runcommand|shell|terminal)$/i.test(item.trim());
  }
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    if (item.action === 'command') {
      return true;
    }
    return /^(bash|runcommand|shell|terminal)$/i.test(
      String(item.display_name || item.name || '').trim()
    );
  }
  return false;
}

export function isOnlyCommandDenials(deniedActions) {
  return (
    Array.isArray(deniedActions) &&
    deniedActions.length > 0 &&
    deniedActions.every(isCommandDenialItem)
  );
}

export function parseResultEnvelope(
  envelope,
  { allowRecoverableCommandDenial = false, allowPlainTextReply = false } = {}
) {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Invalid agy result envelope: expected non-null object');
  }

  const hasDeniedActions =
    Array.isArray(envelope.denied_actions) && envelope.denied_actions.length > 0;
  const recoverableCommandDenial =
    hasDeniedActions &&
    allowRecoverableCommandDenial &&
    isOnlyCommandDenials(envelope.denied_actions);

  if (hasDeniedActions && !recoverableCommandDenial) {
    throw new DeniedActionsError(envelope.denied_actions);
  }

  if (envelope.status !== 'SUCCESS') {
    if (recoverableCommandDenial) {
      throw new DeniedActionsError(envelope.denied_actions);
    }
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

  if (
    (!structured || !isNonEmptyObject(structured)) &&
    allowPlainTextReply &&
    typeof envelope.response === 'string' &&
    envelope.response.trim()
  ) {
    structured = { reply: envelope.response.trim() };
  }

  if (!structured || !isNonEmptyObject(structured)) {
    if (recoverableCommandDenial) {
      throw new DeniedActionsError(envelope.denied_actions);
    }
    throw new Error('agy result envelope contained empty structured_output and unparseable/empty response');
  }

  return {
    conversationId: envelope.conversation_id ?? envelope.conversationId ?? null,
    structured,
    usage: envelope.usage ?? null,
    durationSeconds: envelope.duration_seconds ?? envelope.durationSeconds ?? null,
    ...(recoverableCommandDenial ? { deniedActions: envelope.denied_actions } : {}),
  };
}

export class AgyRunner {
  constructor(options = {}) {
    const {
      agyBin,
      spawnFn = spawn,
      triageSchemaPath = resolveProjectPath('schemas', 'triage.schema.json'),
      directChatSchemaPath = resolveProjectPath('schemas', 'direct-chat.schema.json'),
      demandWindowSchemaPath = resolveProjectPath('schemas', 'demand-window.schema.json'),
      codeQaSchemaPath = resolveProjectPath('schemas', 'code-qa.schema.json'),
      triageCwd,
      triageModel = 'gemini-4-hydrogen-low',
      directChatMode = 'stream',
      directChatModel = 'gemini-4-hydrogen-low',
      directChatTimeoutMs = 60000,
      directChatMaxTurns = 10,
      directChatIdleTimeoutMs = 1800000,
      demandWindowMode = 'stream',
      demandWindowModel,
      demandWindowTimeoutMs,
      demandWindowRecycleAfterTurns = 10,
      codeQaModel = 'gemini-4-hydrogen-medium',
      triageMode = 'stream',
      recycleAfterTurns = 10,
      triageTimeoutMs = 90000,
      codeQaTimeoutMs = 240000,
      startupRetries = 2,
      startupRetryDelayMs = 800,
      logger = null,
    } = options;

    this.agyBin = agyBin || process.env.AGY_BIN || DEFAULT_AGY_BIN;
    this.spawnFn = spawnFn;
    this.triageSchemaPath = triageSchemaPath;
    this.directChatSchemaPath =
      directChatSchemaPath || resolveProjectPath('schemas', 'direct-chat.schema.json');
    this.demandWindowSchemaPath =
      demandWindowSchemaPath || resolveProjectPath('schemas', 'demand-window.schema.json');
    this.codeQaSchemaPath = codeQaSchemaPath;
    this.triageCwd = triageCwd || path.join(os.tmpdir(), 'feishu-agy-triage-empty');

    const explicitTriageModel =
      typeof options.triageModel === 'string' && options.triageModel.trim() !== '';
    this.triageModel = explicitTriageModel ? options.triageModel.trim() : triageModel;
    this.triageTimeoutMs = triageTimeoutMs;
    this.directChatMode = normalizeStreamMode(directChatMode, 'stream');
    this.directChatModel =
      typeof directChatModel === 'string' && directChatModel.trim() !== ''
        ? directChatModel.trim()
        : 'gemini-4-hydrogen-low';
    this.directChatTimeoutMs =
      typeof directChatTimeoutMs === 'number' &&
      Number.isFinite(directChatTimeoutMs) &&
      directChatTimeoutMs > 0
        ? directChatTimeoutMs
        : 60000;
    this.directChatMaxTurns = normalizePositiveInt(directChatMaxTurns, 10);
    this.directChatIdleTimeoutMs =
      typeof directChatIdleTimeoutMs === 'number' &&
      Number.isFinite(directChatIdleTimeoutMs) &&
      directChatIdleTimeoutMs > 0
        ? directChatIdleTimeoutMs
        : 1800000;
    this.demandWindowMode = normalizeStreamMode(demandWindowMode, 'stream');
    this.demandWindowModel =
      demandWindowModel || (explicitTriageModel ? this.triageModel : 'gemini-4-hydrogen-medium');
    this.demandWindowTimeoutMs =
      demandWindowTimeoutMs ?? (options.triageTimeoutMs !== undefined ? this.triageTimeoutMs : 120000);
    this.demandWindowRecycleAfterTurns = normalizePositiveInt(demandWindowRecycleAfterTurns, 10);
    this.codeQaModel = codeQaModel;
    this.triageMode = normalizeStreamMode(triageMode, 'stream');
    this.recycleAfterTurns = Math.max(1, Number(recycleAfterTurns) || 10);
    this.codeQaTimeoutMs = codeQaTimeoutMs;
    this.startupRetries = Math.max(
      0,
      Number.isFinite(Number(startupRetries)) ? Number(startupRetries) : 2
    );
    this.startupRetryDelayMs = Math.max(
      0,
      Number.isFinite(Number(startupRetryDelayMs)) ? Number(startupRetryDelayMs) : 800
    );
    this.logger = logger;

    this._triageSlot = this._createStreamSlot({
      name: 'triage',
      getModel: () => this.triageModel,
      getSchemaPath: () => this.triageSchemaPath,
      getTimeoutMs: () => this.triageTimeoutMs,
      getRecycleAfterTurns: () => this.recycleAfterTurns,
    });
    this._demandWindowSlot = this._createStreamSlot({
      name: 'demandWindow',
      getModel: () => this.demandWindowModel,
      getSchemaPath: () => this.demandWindowSchemaPath,
      getTimeoutMs: () => this.demandWindowTimeoutMs,
      getRecycleAfterTurns: () => this.demandWindowRecycleAfterTurns,
    });
    this._chatSlot = this._createStreamSlot({
      name: 'directChat',
      getModel: () => this.directChatModel,
      getSchemaPath: () => this.directChatSchemaPath,
      getTimeoutMs: () => this.directChatTimeoutMs,
      getRecycleAfterTurns: () => this.directChatMaxTurns,
      allowPlainTextReply: true,
    });
    this._chatLastActiveAt = 0;
    this._chatSessionTurns = 0;
    this._chatPendingResetReason = '';
    this._activeOneShots = new Set();
    this._activeRetryTimers = new Set();
    this._activeByKey = new Map();
    this._disposed = false;
  }

  get _streamWorker() {
    return this._triageSlot.worker;
  }

  set _streamWorker(worker) {
    this._triageSlot.worker = worker;
  }

  get _streamQueue() {
    return this._triageSlot.queue;
  }

  set _streamQueue(queue) {
    this._triageSlot.queue = queue;
  }

  get _demandWindowWorker() {
    return this._demandWindowSlot.worker;
  }

  get _chatWorker() {
    return this._chatSlot.worker;
  }

  _createStreamSlot({
    name,
    getModel,
    getSchemaPath,
    getTimeoutMs,
    getRecycleAfterTurns,
    allowPlainTextReply = false,
  }) {
    return {
      name,
      getModel,
      getSchemaPath,
      getTimeoutMs,
      getRecycleAfterTurns,
      allowPlainTextReply: Boolean(allowPlainTextReply),
      worker: null,
      queue: Promise.resolve(),
      queuedTurns: new Set(),
    };
  }

  _trackActiveKey(cancelKey, entry) {
    const key = typeof cancelKey === 'string' ? cancelKey.trim() : String(cancelKey ?? '').trim();
    if (!key) {
      return () => {};
    }
    let set = this._activeByKey.get(key);
    if (!set) {
      set = new Set();
      this._activeByKey.set(key, set);
    }
    set.add(entry);
    return () => {
      const current = this._activeByKey.get(key);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) {
        this._activeByKey.delete(key);
      }
    };
  }

  cancelByKey(cancelKey) {
    const key = typeof cancelKey === 'string' ? cancelKey.trim() : String(cancelKey ?? '').trim();
    if (!key) {
      return false;
    }
    const set = this._activeByKey.get(key);
    if (!set || set.size === 0) {
      return false;
    }
    const cancelErr = new AgyCancelledError(`agy execution cancelled for key: ${key}`);
    for (const entry of [...set]) {
      entry.abort(cancelErr);
    }
    return true;
  }

  _ensureDir(dirPath) {
    if (!dirPath || this.spawnFn !== spawn) {
      return;
    }
    fs.mkdirSync(dirPath, { recursive: true });
  }

  _killChild(child) {
    killProcessTree(child, {
      spawnFn: this.spawnFn,
      useTaskkill: this.spawnFn === spawn,
    });
  }

  _sanitizeFollowup(result) {
    if (result?.structured && result.structured.suggested_followup_reply != null) {
      result.structured.suggested_followup_reply = sanitizeExternalDraft(
        result.structured.suggested_followup_reply
      );
    }
    return result;
  }

  async _runWithStreamSlotOrFallback(slot, mode, prompt, { cancelKey, oneShotOptions }) {
    if (this._disposed) {
      throw new Error('AgyRunner has been disposed');
    }

    if (mode === 'stream') {
      try {
        const res = await this._enqueueStreamSlotTurn(slot, prompt, { cancelKey });
        return this._sanitizeFollowup(res);
      } catch (err) {
        if (
          this._disposed ||
          err instanceof DeniedActionsError ||
          err instanceof AgyTimeoutError ||
          err instanceof AgyCancelledError ||
          err?.isTimeout ||
          err?.isCancelled
        ) {
          throw err;
        }
        const fallbackRes = await this.runOneShot({
          prompt,
          ...oneShotOptions,
          cancelKey,
        });
        return this._sanitizeFollowup(fallbackRes);
      }
    }

    const res = await this.runOneShot({
      prompt,
      ...oneShotOptions,
      cancelKey,
    });
    return this._sanitizeFollowup(res);
  }

  async triage(prompt, { cancelKey } = {}) {
    return this._runWithStreamSlotOrFallback(this._triageSlot, this.triageMode, prompt, {
      cancelKey,
      oneShotOptions: {
        model: this.triageModel,
        schemaPath: this.triageSchemaPath,
        cwd: this.triageCwd,
        timeoutMs: this.triageTimeoutMs,
      },
    });
  }

  async extractDemandWindow(prompt, { cancelKey } = {}) {
    return this._runWithStreamSlotOrFallback(
      this._demandWindowSlot,
      this.demandWindowMode,
      prompt,
      {
        cancelKey,
        oneShotOptions: {
          model: this.demandWindowModel,
          schemaPath: this.demandWindowSchemaPath,
          cwd: this.triageCwd,
          sandbox: true,
          timeoutMs: this.demandWindowTimeoutMs,
        },
      }
    );
  }

  async directChat(promptOrBuilder, { cancelKey, nowMs = () => Date.now() } = {}) {
    if (this._disposed) {
      throw new Error('AgyRunner has been disposed');
    }

    const resolvePrompt = (isFirstTurn) =>
      typeof promptOrBuilder === 'function'
        ? String(promptOrBuilder({ isFirstTurn }) ?? '')
        : String(promptOrBuilder ?? '');

    const finalize = (res, usedStream, autoResetReason = '') => {
      const now = nowMs();
      this._chatLastActiveAt = now;
      if (usedStream) {
        const turnsAfter =
          this._chatSlot.worker && !this._chatSlot.worker.closed ? this._chatSlot.worker.turns : 0;
        this._chatSessionTurns = turnsAfter;
        if (turnsAfter === 0) {
          this._chatPendingResetReason = 'max_turns';
        }
      } else {
        this._chatSessionTurns = 0;
      }
      const rawReply = res?.structured?.reply ?? '';
      const reply = sanitizeExternalDraft(rawReply);
      return {
        ...res,
        reply,
        turns: this._chatSessionTurns,
        maxTurns: this.directChatMaxTurns,
        autoResetReason,
      };
    };

    const oneShotOptions = {
      model: this.directChatModel,
      schemaPath: this.directChatSchemaPath,
      cwd: this.triageCwd,
      sandbox: true,
      timeoutMs: this.directChatTimeoutMs,
      allowPlainTextReply: true,
    };

    let autoResetReason = '';
    if (this.directChatMode === 'stream') {
      try {
        const res = await this._enqueueStreamSlotTurn(this._chatSlot, resolvePrompt, {
          cancelKey,
          beforeTurn: () => {
            if (
              this._chatSlot.worker &&
              !this._chatSlot.worker.closed &&
              this._chatLastActiveAt > 0 &&
              nowMs() - this._chatLastActiveAt >= this.directChatIdleTimeoutMs
            ) {
              this._closeStreamSlot(this._chatSlot);
              this._chatSessionTurns = 0;
              autoResetReason = 'idle_timeout';
              this._chatPendingResetReason = '';
            } else if (this._chatPendingResetReason) {
              autoResetReason = this._chatPendingResetReason;
              this._chatPendingResetReason = '';
            }
          },
        });
        return finalize(res, true, autoResetReason);
      } catch (err) {
        if (
          this._disposed ||
          err instanceof DeniedActionsError ||
          err instanceof AgyTimeoutError ||
          err instanceof AgyCancelledError ||
          err?.isTimeout ||
          err?.isCancelled
        ) {
          throw err;
        }
        const fallbackRes = await this.runOneShot({
          prompt: resolvePrompt(true),
          ...oneShotOptions,
          cancelKey,
        });
        return finalize(fallbackRes, false, autoResetReason);
      }
    }

    const res = await this.runOneShot({
      prompt: resolvePrompt(true),
      ...oneShotOptions,
      cancelKey,
    });
    return finalize(res, false, autoResetReason);
  }

  resetDirectChat() {
    const resetErr = new AgyCancelledError('Direct chat session reset');
    this._closeStreamSlot(this._chatSlot, {
      killIfPending: true,
      forceKill: true,
      closeError: resetErr,
    });
    for (const entry of [...this._chatSlot.queuedTurns]) {
      entry.abort(resetErr);
    }
    this._chatLastActiveAt = 0;
    this._chatSessionTurns = 0;
    this._chatPendingResetReason = '';
  }

  getDirectChatStatus({ nowMs = () => Date.now() } = {}) {
    const workerAlive = Boolean(this._chatSlot.worker && !this._chatSlot.worker.closed);
    const expired =
      workerAlive &&
      this._chatLastActiveAt > 0 &&
      nowMs() - this._chatLastActiveAt >= this.directChatIdleTimeoutMs;
    const active = workerAlive && !expired;
    return {
      active,
      turns: active ? this._chatSessionTurns : 0,
      maxTurns: this.directChatMaxTurns,
      lastActiveAt: this._chatLastActiveAt,
      idleTimeoutMs: this.directChatIdleTimeoutMs,
      model: this.directChatModel,
    };
  }

  _ensureStreamWorker() {
    return this._ensureStreamSlotWorker(this._triageSlot);
  }

  _closeStreamWorker(opts = {}) {
    this._closeStreamSlot(this._triageSlot, opts);
  }

  _ensureStreamSlotWorker(slot) {
    if (slot.worker && !slot.worker.closed) {
      return slot.worker;
    }

    this._ensureDir(this.triageCwd);

    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      slot.getModel(),
      '--mode',
      'plan',
      '--sandbox',
      '--json-schema',
      slot.getSchemaPath(),
    ];

    const child = this.spawnFn(this.agyBin, args, {
      shell: false,
      windowsHide: true,
      cwd: this.triageCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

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
            const parsed = parseResultEnvelope(obj.result, {
              allowPlainTextReply: Boolean(slot.allowPlainTextReply),
            });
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
      worker.stdoutBuffer += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
      flushBuffer(false);
      if (!worker.closed && Buffer.byteLength(worker.stdoutBuffer, 'utf8') > MAX_STDOUT_BYTES) {
        this._killChild(child);
        worker.closed = true;
        worker.stdoutBuffer = '';
        if (slot.worker === worker) {
          slot.worker = null;
        }
        rejectPending(new Error(`agy stream worker stdout exceeded ${MAX_STDOUT_BYTES} bytes`));
      }
    });

    child.stderr?.on('data', (chunk) => {
      const text = Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk);
      worker.stderrTail = (worker.stderrTail + text).slice(-MAX_STDERR_TAIL);
    });

    child.on('error', (err) => {
      worker.closed = true;
      if (slot.worker === worker) {
        slot.worker = null;
      }
      rejectPending(err);
    });

    child.stdin?.on?.('error', (err) => {
      worker.closed = true;
      if (slot.worker === worker) {
        slot.worker = null;
      }
      rejectPending(err);
    });

    child.on('close', (code, signal) => {
      worker.stdoutBuffer += stdoutDecoder.end();
      const stderrTailEnd = stderrDecoder.end();
      if (stderrTailEnd) {
        worker.stderrTail = (worker.stderrTail + stderrTailEnd).slice(-MAX_STDERR_TAIL);
      }
      flushBuffer(true);
      worker.closed = true;
      if (slot.worker === worker) {
        slot.worker = null;
      }
      rejectPending(
        new Error(
          `agy stream worker closed unexpectedly (code=${code}, signal=${signal})${worker.stderrTail ? `: ${worker.stderrTail.trim()}` : ''}`
        )
      );
    });

    slot.worker = worker;
    return worker;
  }

  _closeStreamSlot(slot, { killIfPending = false, forceKill = false, closeError = null } = {}) {
    const worker = slot?.worker;
    if (!worker) {
      return;
    }
    slot.worker = null;
    worker.closed = true;
    const hadPending = Boolean(worker.pendingTurn);
    if (worker.pendingTurn) {
      const pending = worker.pendingTurn;
      worker.pendingTurn = null;
      clearTimeout(pending.timer);
      pending.reject(closeError || new Error('agy stream worker closed'));
    }
    try {
      if (worker.child?.stdin && !worker.child.stdin.destroyed && !worker.child.stdin.writableEnded) {
        worker.child.stdin.end();
      }
    } catch {
      // Ignore close errors
    }
    if (forceKill || (killIfPending && hadPending)) {
      this._killChild(worker.child);
    }
  }

  _enqueueStreamSlotTurn(slot, promptOrBuilder, { cancelKey, beforeTurn } = {}) {
    if (this._disposed) {
      return Promise.reject(new Error('AgyRunner has been disposed'));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let isActive = false;
      let untrackQueued = () => {};

      const turnEntry = {
        aborted: false,
        abort: (err) => {
          if (settled || isActive) {
            return;
          }
          turnEntry.aborted = true;
          settled = true;
          slot.queuedTurns.delete(turnEntry);
          untrackQueued();
          reject(err || new Error('AgyRunner has been disposed'));
        },
      };

      slot.queuedTurns.add(turnEntry);
      untrackQueued = this._trackActiveKey(cancelKey, turnEntry);

      const settleResolve = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };

      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const runTask = async () => {
        slot.queuedTurns.delete(turnEntry);
        untrackQueued();

        if (turnEntry.aborted || settled) {
          return;
        }
        if (this._disposed) {
          settleReject(new Error('AgyRunner has been disposed'));
          return;
        }

        isActive = true;
        try {
          beforeTurn?.();
          const isFirstTurn = !slot.worker || slot.worker.closed || slot.worker.turns === 0;
          const prompt =
            typeof promptOrBuilder === 'function' ? promptOrBuilder(isFirstTurn) : promptOrBuilder;
          const res = await this._runStreamSlotTurn(slot, prompt, cancelKey);
          settleResolve(res);
        } catch (err) {
          this._closeStreamSlot(slot);
          settleReject(err);
        }
      };

      slot.queue = slot.queue.then(runTask, runTask);
    });
  }

  async _runStreamSlotTurn(slot, prompt, cancelKey) {
    const worker = this._ensureStreamSlotWorker(slot);
    const timeoutMs = slot.getTimeoutMs();

    const result = await new Promise((resolve, reject) => {
      if (!worker.child?.stdin || worker.child.stdin.destroyed || worker.child.stdin.writableEnded) {
        reject(new Error('agy stream worker stdin is not writable'));
        return;
      }

      let settled = false;
      let untrack = () => {};
      const cleanup = () => {
        untrack();
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        if (worker.pendingTurn) {
          worker.pendingTurn = null;
        }
        this._killChild(worker.child);
        this._closeStreamSlot(slot);
        reject(new AgyTimeoutError(`agy stream worker timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const safeResolve = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve(val);
      };
      const safeReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        reject(err);
      };

      untrack = this._trackActiveKey(cancelKey, {
        abort: (err) => {
          if (settled) return;
          if (worker.pendingTurn) {
            worker.pendingTurn = null;
          }
          this._killChild(worker.child);
          this._closeStreamSlot(slot);
          safeReject(err || new AgyCancelledError(`agy ${slot.name} cancelled for ${cancelKey}`));
        },
      });

      worker.pendingTurn = { resolve: safeResolve, reject: safeReject, timer };

      try {
        const payload = `${JSON.stringify({ event: 'user', message: { content: String(prompt ?? '') } })}\n`;
        worker.child.stdin.write(payload, 'utf8');
      } catch (err) {
        worker.pendingTurn = null;
        safeReject(err);
      }
    });

    worker.turns += 1;
    if (worker.turns >= slot.getRecycleAfterTurns()) {
      this._closeStreamSlot(slot);
    }

    return result;
  }

  _waitRetryDelay(delayMs, cancelKey) {
    if (this._disposed) {
      return Promise.reject(new Error('AgyRunner has been disposed'));
    }
    const waitMs = Math.max(0, Number(delayMs) || 0);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let untrack = () => {};
      const entry = {
        abort: (err) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          this._activeRetryTimers.delete(entry);
          untrack();
          reject(err || new Error('AgyRunner has been disposed'));
        },
      };
      this._activeRetryTimers.add(entry);
      untrack = this._trackActiveKey(cancelKey, entry);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this._activeRetryTimers.delete(entry);
        untrack();
        if (this._disposed) {
          reject(new Error('AgyRunner has been disposed'));
          return;
        }
        resolve();
      }, waitMs);
    });
  }

  async runOneShot(options = {}) {
    if (this._disposed) {
      throw new Error('AgyRunner has been disposed');
    }

    const maxAttempts = 1 + Math.max(0, Number(this.startupRetries) || 0);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this._disposed) {
        throw new Error('AgyRunner has been disposed');
      }
      try {
        return await this._runOneShotAttempt(options);
      } catch (err) {
        const canRetry =
          attempt + 1 < maxAttempts && !this._disposed && isTransientStartupError(err);
        if (!canRetry) {
          throw err;
        }
        const delayMs = this.startupRetryDelayMs * (attempt + 1);
        this.logger?.warn?.(
          `[AgyRunner] Transient startup error (attempt ${attempt + 1}/${maxAttempts}), retrying in ${delayMs}ms: ${err?.message || err}`
        );
        await this._waitRetryDelay(delayMs, options.cancelKey);
        if (this._disposed) {
          throw new Error('AgyRunner has been disposed');
        }
      }
    }
  }

  async _runOneShotAttempt({
    prompt,
    model,
    schemaPath,
    addDir,
    addDirs = [],
    conversationId,
    cwd,
    ensureCwd = true,
    sandbox = true,
    settingsJson = '',
    timeoutMs,
    allowRecoverableCommandDenial = false,
    allowPlainTextReply = false,
    cancelKey,
    onProgress,
  } = {}) {
    if (this._disposed) {
      throw new Error('AgyRunner has been disposed');
    }

    if (cwd && ensureCwd !== false) {
      this._ensureDir(cwd);
    }

    const effectiveModel = model || this.triageModel;
    const effectiveSchema = schemaPath || this.triageSchemaPath;
    const effectiveTimeout = timeoutMs ?? this.codeQaTimeoutMs;
    const uniqueAddDirs = normalizeAddDirs(addDir, addDirs);
    const addDirArgs = uniqueAddDirs.flatMap((dir) => ['--add-dir', dir]);
    const useSandbox = sandbox !== false;
    const hasSettingsJson = typeof settingsJson === 'string' && settingsJson.trim() !== '';

    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      effectiveModel,
      '--mode',
      'plan',
      ...(useSandbox ? ['--sandbox'] : []),
      ...(hasSettingsJson ? ['--settings', settingsJson] : []),
      ...addDirArgs,
      ...(conversationId ? ['--conversation', conversationId] : []),
      '--json-schema',
      effectiveSchema,
    ];

    return new Promise((resolve, reject) => {
      const child = this.spawnFn(this.agyBin, args, {
        shell: false,
        windowsHide: true,
        ...(cwd ? { cwd } : {}),
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdoutBuffer = '';
      let rawStdout = '';
      let rawStdoutTruncated = false;
      let stderrTail = '';
      let settled = false;
      let timer = null;
      const startedAt = Date.now();
      let stepCount = 0;
      let untrack = () => {};

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        this._activeOneShots.delete(entry);
        untrack();
        if (timer) clearTimeout(timer);
        reject(err);
      };

      const finishOk = (val) => {
        if (settled) return;
        settled = true;
        this._activeOneShots.delete(entry);
        untrack();
        if (timer) clearTimeout(timer);
        resolve(val);
      };

      const entry = {
        child,
        abort: (err) => {
          this._killChild(child);
          finishErr(err || new Error('AgyRunner has been disposed'));
        },
      };
      this._activeOneShots.add(entry);
      untrack = this._trackActiveKey(cancelKey, entry);

      timer = setTimeout(() => {
        this._killChild(child);
        finishErr(new AgyTimeoutError(`agy one-shot timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);

      const processLine = (line) => {
        if (settled) return;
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
          try {
            const parsed = parseResultEnvelope(obj.result, {
              allowRecoverableCommandDenial,
              allowPlainTextReply,
            });
            finishOk(parsed);
          } catch (err) {
            finishErr(err);
          }
          return;
        }
        if (obj.event === 'error') {
          const msg = obj.message || obj.error || JSON.stringify(obj);
          finishErr(new Error(`agy one-shot error event: ${msg}`));
          return;
        }
        const progressInfo = extractStreamProgress(obj);
        if (progressInfo) {
          stepCount += 1;
          try {
            onProgress?.({
              ...progressInfo,
              stepCount,
              elapsedMs: Date.now() - startedAt,
            });
          } catch {
            // Ignore progress callback failures
          }
        }
      };

      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');

      const flushBuffer = (flushRemainder = false) => {
        let newlineIdx;
        while ((newlineIdx = stdoutBuffer.indexOf('\n')) !== -1) {
          const line = stdoutBuffer.slice(0, newlineIdx);
          stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
          processLine(line);
          if (settled) return;
        }
        if (flushRemainder && stdoutBuffer.trim()) {
          const tail = stdoutBuffer;
          stdoutBuffer = '';
          processLine(tail);
        }
      };

      child.stdout?.on('data', (chunk) => {
        if (settled) return;
        const text = Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
        if (!rawStdoutTruncated) {
          if (Buffer.byteLength(rawStdout + text, 'utf8') <= MAX_STDOUT_BYTES) {
            rawStdout += text;
          } else {
            rawStdoutTruncated = true;
          }
        }
        stdoutBuffer += text;
        flushBuffer(false);
        if (!settled && Buffer.byteLength(stdoutBuffer, 'utf8') > MAX_STDOUT_BYTES) {
          stdoutBuffer = '';
          this._killChild(child);
          finishErr(new Error(`agy one-shot stdout exceeded ${MAX_STDOUT_BYTES} bytes`));
        }
      });

      child.stderr?.on('data', (chunk) => {
        const text = Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk);
        stderrTail = (stderrTail + text).slice(-MAX_STDERR_TAIL);
      });

      child.on('error', (err) => {
        finishErr(err);
      });

      child.stdin?.on?.('error', () => {
        // Ignore EPIPE when child exits early before stdin.end()
      });

      child.on('close', (code) => {
        if (settled) return;
        const stdoutTailEnd = stdoutDecoder.end();
        if (stdoutTailEnd) {
          if (!rawStdoutTruncated) {
            if (Buffer.byteLength(rawStdout + stdoutTailEnd, 'utf8') <= MAX_STDOUT_BYTES) {
              rawStdout += stdoutTailEnd;
            } else {
              rawStdoutTruncated = true;
            }
          }
          stdoutBuffer += stdoutTailEnd;
        }
        const stderrTailEnd = stderrDecoder.end();
        if (stderrTailEnd) {
          stderrTail = (stderrTail + stderrTailEnd).slice(-MAX_STDERR_TAIL);
        }
        flushBuffer(true);
        if (settled) return;

        const trimmed = rawStdout.trim();
        if (code !== 0) {
          finishErr(
            new Error(
              `agy one-shot exited with code ${code}${stderrTail.trim() ? `: ${stderrTail.trim()}` : trimmed ? `: ${trimmed.slice(0, 300)}` : ''}`
            )
          );
          return;
        }
        if (!trimmed) {
          finishErr(new Error('agy one-shot returned empty stdout'));
          return;
        }
        try {
          const obj = JSON.parse(trimmed);
          const envelope = obj && typeof obj === 'object' && obj.event === 'result' ? obj.result : obj;
          const parsed = parseResultEnvelope(envelope, {
            allowRecoverableCommandDenial,
            allowPlainTextReply,
          });
          finishOk(parsed);
        } catch (err) {
          finishErr(err);
        }
      });

      try {
        if (!settled && child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
          const payload = `${JSON.stringify({ event: 'user', message: { content: String(prompt ?? '') } })}\n`;
          child.stdin.write(payload, 'utf8');
          child.stdin.end();
        }
      } catch {
        // Ignore stdin write/end errors
      }
    });
  }

  async analyzeCode({
    repoPath,
    extraAddDirs = [],
    prompt,
    conversationId,
    model,
    timeoutMs,
    sameBranchMcp = false,
    cancelKey,
    onProgress,
  } = {}) {
    const result = await this.runOneShot({
      prompt,
      model: model || this.codeQaModel,
      schemaPath: this.codeQaSchemaPath,
      addDir: repoPath,
      addDirs: extraAddDirs,
      cwd: repoPath || undefined,
      ensureCwd: false,
      sandbox: true,
      settingsJson: sameBranchMcp ? CODE_QA_READONLY_SETTINGS : CODE_QA_CROSS_BRANCH_SETTINGS,
      conversationId,
      timeoutMs: timeoutMs ?? this.codeQaTimeoutMs,
      allowRecoverableCommandDenial: true,
      cancelKey,
      onProgress,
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
    this._closeStreamSlot(this._triageSlot, { killIfPending: true, forceKill: true });
    this._closeStreamSlot(this._demandWindowSlot, { killIfPending: true, forceKill: true });
    this._closeStreamSlot(this._chatSlot, { killIfPending: true, forceKill: true });
    for (const slot of [this._triageSlot, this._demandWindowSlot, this._chatSlot]) {
      for (const entry of [...slot.queuedTurns]) {
        entry.abort(new Error('AgyRunner has been disposed'));
      }
    }
    for (const entry of [...this._activeRetryTimers]) {
      entry.abort();
    }
    for (const entry of [...this._activeOneShots]) {
      entry.abort();
    }
  }
}
