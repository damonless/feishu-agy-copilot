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
const DEFAULT_SYNC_CARD_TIMEOUT_MS = 2200;

function parseJsonObjectSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function resolvePostPayload(rawContent) {
  const obj = parseJsonObjectSafe(rawContent);
  if (!obj || typeof obj !== 'object') return null;
  if (obj.zh_cn && typeof obj.zh_cn === 'object') return obj.zh_cn;
  if (obj.en_us && typeof obj.en_us === 'object') return obj.en_us;
  if (Array.isArray(obj.content) || typeof obj.title === 'string' || Array.isArray(obj.files)) {
    return obj;
  }
  for (const val of Object.values(obj)) {
    if (
      val &&
      typeof val === 'object' &&
      (Array.isArray(val.content) || typeof val.title === 'string' || Array.isArray(val.files))
    ) {
      return val;
    }
  }
  return null;
}

function formatPostParagraph(elements) {
  if (!Array.isArray(elements)) return '';
  return elements
    .map((el) => {
      if (!el || typeof el !== 'object') return '';
      if (el.tag === 'text') return el.text || '';
      if (el.tag === 'a') {
        const href = el.href || '';
        return el.text ? `[${el.text}](${href})` : href;
      }
      if (el.tag === 'at') {
        return `@${el.user_name || el.user_id || ''}`;
      }
      if (el.tag === 'img') return '[image]';
      if (el.tag === 'media') return '[media]';
      return el.text || '';
    })
    .join('');
}

export function normalizeSdkMessageEvent(data) {
  const sender = data?.sender || {};
  const msg = data?.message || data || {};
  const messageType = msg.message_type || 'text';
  let content;
  let rawContent;

  if (messageType === 'text') {
    const parsed = parseJsonObjectSafe(msg.content);
    if (typeof parsed?.text === 'string') {
      content = parsed.text;
    } else {
      content = typeof msg.content === 'string' ? msg.content : String(msg.content ?? '');
    }
  } else if (messageType === 'post') {
    rawContent = msg.content;
    const post = resolvePostPayload(msg.content);
    if (post && typeof post === 'object') {
      const lines = [];
      if (typeof post.title === 'string' && post.title.trim()) {
        lines.push(post.title);
      }
      if (Array.isArray(post.content)) {
        for (const paragraph of post.content) {
          lines.push(formatPostParagraph(paragraph));
        }
      }
      if (Array.isArray(post.files)) {
        for (const f of post.files) {
          if (!f || typeof f !== 'object') continue;
          const name = f.file_name || f.name || '';
          lines.push(name ? `[file:${name}]` : '[file]');
        }
      }
      content =
        lines.length > 0
          ? lines.join('\n')
          : typeof msg.content === 'string'
            ? msg.content
            : String(msg.content ?? '');
    } else {
      content = typeof msg.content === 'string' ? msg.content : String(msg.content ?? '');
    }
  } else {
    rawContent = msg.content;
    content = typeof msg.content === 'string' ? msg.content : String(msg.content ?? '');
  }

  return {
    message_id: msg.message_id || '',
    root_id: msg.root_id || '',
    parent_id: msg.parent_id || '',
    thread_id: msg.thread_id || '',
    chat_id: msg.chat_id || '',
    chat_type: msg.chat_type || '',
    message_type: messageType,
    create_time: msg.create_time ? String(msg.create_time) : '',
    content,
    ...(rawContent !== undefined ? { raw_content: rawContent } : {}),
    mentions: Array.isArray(msg.mentions) ? msg.mentions : [],
    sender_id: sender.sender_id?.open_id || sender.open_id || '',
    sender_type: sender.sender_type || 'user',
  };
}

export function normalizeSdkCardActionEvent(data) {
  const action = data?.action || {};
  const context = data?.context || {};
  const operator = data?.operator || {};

  return {
    type: 'card.action.trigger',
    event_id: data?.event_id || data?.header?.event_id || '',
    timestamp: String(data?.create_time || Date.now()),
    operator_id: operator.open_id || '',
    message_id: context.open_message_id || data?.open_message_id || '',
    chat_id: context.open_chat_id || data?.open_chat_id || '',
    token: data?.token || '',
    action_tag: action.tag || '',
    action_name: action.name || action.element_id || '',
    action_value: action.value ?? '',
    form_value: action.form_value ?? '',
    input_value: action.input_value ?? '',
    option: action.option ?? '',
    options: action.options ?? '',
    checked: action.checked,
  };
}

function normalizeEventTimestampMs(raw) {
  if (raw === undefined || raw === null || raw === '') return Date.now();
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return Date.now();
  return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num);
}

export function normalizeSdkBotMenuEvent(data) {
  const operator = data?.operator || {};
  const operatorId =
    operator?.operator_id?.open_id ||
    operator?.open_id ||
    data?.operator_id?.open_id ||
    (typeof data?.operator_id === 'string' ? data.operator_id : '') ||
    '';
  const rawTs = data?.timestamp || data?.create_time || data?.header?.create_time;
  const tsMs = normalizeEventTimestampMs(rawTs);

  return {
    type: 'application.bot.menu_v6',
    event_id: data?.event_id || data?.header?.event_id || '',
    event_key:
      typeof data?.event_key === 'string'
        ? data.event_key.trim()
        : String(data?.event_key ?? '').trim(),
    operator_id: operatorId,
    operator_name: operator?.operator_name || '',
    timestamp: String(tsMs),
  };
}

export class LarkEventBus extends EventEmitter {
  constructor({
    larkCli,
    binPath,
    spawnFn,
    cwd,
    logger,
    backoffMs = DEFAULT_BACKOFF_MS,
    appId = '',
    appSecret = '',
    useNativeWs,
    consumeBotMenuInCli,
    sdkModule = null,
    cardActionHandler = null,
    syncCardTimeoutMs = DEFAULT_SYNC_CARD_TIMEOUT_MS,
    maxWsStartRetries = Infinity,
  } = {}) {
    super();
    this.binPath = larkCli?.binPath || resolveLarkCliBin(binPath);
    this.spawnFn = spawnFn || larkCli?.spawnFn || spawn;
    this.cwd = cwd || larkCli?.cwd || process.cwd();
    this.logger = logger || console;
    this.backoffMs = Array.isArray(backoffMs) && backoffMs.length > 0 ? backoffMs : DEFAULT_BACKOFF_MS;
    this.appId = typeof appId === 'string' ? appId.trim() : String(appId ?? '').trim();
    this.appSecret = typeof appSecret === 'string' ? appSecret.trim() : String(appSecret ?? '').trim();
    this.useNativeWs =
      useNativeWs !== undefined ? Boolean(useNativeWs) : Boolean(this.appId && this.appSecret);
    this.consumeBotMenuInCli =
      consumeBotMenuInCli !== undefined ? Boolean(consumeBotMenuInCli) : Boolean(this.appId);
    this.mode = this.useNativeWs ? 'native_ws' : 'cli';
    this.transportMode = this.mode;
    this.degradedReason =
      !this.useNativeWs && this.appId && !this.appSecret
        ? 'missing_app_secret'
        : !this.useNativeWs
          ? 'cli_mode'
          : '';
    this.sdkModule = sdkModule;
    this._cardActionHandler = typeof cardActionHandler === 'function' ? cardActionHandler : null;
    const parsedTimeout = Number(syncCardTimeoutMs);
    this.syncCardTimeoutMs =
      Number.isFinite(parsedTimeout) && parsedTimeout > 0
        ? parsedTimeout
        : DEFAULT_SYNC_CARD_TIMEOUT_MS;
    this.maxWsStartRetries =
      maxWsStartRetries === Infinity
        ? Infinity
        : Number.isInteger(maxWsStartRetries) && maxWsStartRetries >= 1
          ? maxWsStartRetries
          : Infinity;
    this._wsClient = null;
    this._wsStartSeq = 0;
    this._wsRestartTimer = null;
    this.wsReady = false;
    this.lastWsError = null;
    this.stopping = false;
    this.started = false;
    this.consumers = new Map();
  }

  isReady() {
    if (!this.started || this.stopping) return false;
    if (this.useNativeWs) {
      return Boolean(this.wsReady);
    }
    let requiredCount = 0;
    for (const state of this.consumers.values()) {
      if (state.optional) continue;
      requiredCount += 1;
      if (!state.ready) return false;
    }
    return requiredCount > 0;
  }

  getHealth() {
    return {
      ready: this.isReady(),
      wsReady: this.useNativeWs ? Boolean(this.wsReady) : null,
      transportMode: this.transportMode,
      degradedReason: this.degradedReason || '',
      lastError: this.lastWsError || null,
    };
  }

  setCardActionHandler(fn) {
    this._cardActionHandler = typeof fn === 'function' ? fn : null;
  }

  start() {
    if (this.started && !this.stopping) {
      return;
    }
    this.stopping = false;
    this.started = true;
    if (this.useNativeWs) {
      void this.#startNativeWs();
      return;
    }
    if (this.degradedReason === 'missing_app_secret') {
      this.logger.warn?.(
        '[LarkEventBus] ⚠️ 未配置 appSecret，已降级为 CLI 事件消费模式：卡片同步回执与快速更新不可用；已尝试通过 CLI 监听底部菜单（application.bot.menu_v6）。建议在 config/repos.json 中配置 appSecret（或设置 FEISHU_APP_SECRET）以启用原生 WS 长连接。'
      );
    }
    this.#spawnConsumer('im.message.receive_v1', 'message');
    this.#spawnConsumer('card.action.trigger', 'card_action');
    if (this.consumeBotMenuInCli) {
      this.#spawnConsumer('application.bot.menu_v6', 'bot_menu', 0, {
        optional: true,
        normalize: normalizeSdkBotMenuEvent,
      });
    }
  }

  #handleNativeWsFailure(err, { seq, attempt, wsClient, source = 'start' }) {
    if (wsClient) {
      try {
        wsClient.close?.({ force: true });
      } catch {
        // ignore ws close errors
      }
      if (this._wsClient === wsClient) {
        this._wsClient = null;
      }
    }
    if (this.stopping || seq !== this._wsStartSeq) return;

    // Bump sequence so any duplicate error callback or late event from the dead client is ignored.
    const retrySeq = ++this._wsStartSeq;
    this.wsReady = false;
    const errMsg = err?.message || String(err);
    this.lastWsError = errMsg;
    const nextAttempt = attempt + 1;
    const willRetry = nextAttempt < this.maxWsStartRetries;
    const failureLabel = source === 'runtime' ? 'terminal error' : 'failed to start';

    if (willRetry) {
      const idx = Math.min(attempt, this.backoffMs.length - 1);
      const delayMs = this.backoffMs[idx];
      this.logger.error?.(
        `[LarkEventBus][native_ws] ${failureLabel} (attempt ${nextAttempt}); retrying in ${delayMs}ms:`,
        errMsg
      );
      this.emit('ws_error', {
        error: err,
        message: errMsg,
        attempt: nextAttempt,
        willRetry: true,
        retryDelayMs: delayMs,
        source,
      });
      this._wsRestartTimer = setTimeout(() => {
        this._wsRestartTimer = null;
        if (!this.stopping && retrySeq === this._wsStartSeq) {
          void this.#startNativeWs(nextAttempt);
        }
      }, delayMs);
      if (typeof this._wsRestartTimer.unref === 'function') {
        this._wsRestartTimer.unref();
      }
    } else {
      this.logger.error?.(
        `[LarkEventBus][native_ws] ${failureLabel} after ${nextAttempt} attempts; giving up:`,
        errMsg
      );
      this.emit('ws_error', {
        error: err,
        message: errMsg,
        attempt: nextAttempt,
        willRetry: false,
        source,
      });
    }
  }

  async #startNativeWs(attempt = 0) {
    if (this._wsRestartTimer) {
      clearTimeout(this._wsRestartTimer);
      this._wsRestartTimer = null;
    }
    const seq = ++this._wsStartSeq;
    let activeAttempt = attempt;
    this.wsReady = false;
    let wsClient = null;
    try {
      const sdk = this.sdkModule || (await import('@larksuiteoapi/node-sdk'));
      if (this.stopping || seq !== this._wsStartSeq) return;

      const eventDispatcher = new sdk.EventDispatcher({
        loggerLevel: sdk.LoggerLevel?.warn ?? 2,
      }).register({
        'im.message.receive_v1': async (data) => {
          if (!this.stopping) {
            this.emit('message', normalizeSdkMessageEvent(data));
          }
        },
        'application.bot.menu_v6': async (data) => {
          if (!this.stopping) {
            this.emit('bot_menu', normalizeSdkBotMenuEvent(data));
          }
        },
        'card.action.trigger': async (data) => {
          if (this.stopping) return {};
          const startedAt = Date.now();
          const ev = normalizeSdkCardActionEvent(data);
          const parsedActionVal = parseJsonObjectSafe(ev.action_value);
          const parsedForm = parseJsonObjectSafe(ev.form_value);
          const formKeys =
            parsedForm && typeof parsedForm === 'object' && !Array.isArray(parsedForm)
              ? Object.keys(parsedForm)
              : [];
          const actionValueAction =
            parsedActionVal && typeof parsedActionVal === 'object'
              ? String(parsedActionVal.action || '')
              : '';
          let reply = {};
          let timer = null;
          try {
            if (!this._cardActionHandler) {
              this.emit('card_action', ev);
              return reply;
            }
            const timeoutPromise = new Promise((resolve) => {
              timer = setTimeout(() => {
                this.logger.warn?.(
                  `[LarkEventBus][native_ws] cardActionHandler timed out after ${this.syncCardTimeoutMs}ms`
                );
                resolve(null);
              }, this.syncCardTimeoutMs);
            });
            const result = await Promise.race([
              Promise.resolve().then(() => this._cardActionHandler(ev)),
              timeoutPromise,
            ]);
            if (result && (result.card || result.toast)) {
              reply = {
                ...(result.toast ? { toast: result.toast } : {}),
                ...(result.card ? { card: { type: 'raw', data: result.card } } : {}),
              };
            }
            return reply;
          } catch (err) {
            this.logger.error?.(
              '[LarkEventBus][native_ws] cardActionHandler error:',
              err?.message || err
            );
            return reply;
          } finally {
            if (timer) clearTimeout(timer);
            this.logger.info?.('[LarkEventBus][native_ws] card.action.trigger', {
              action_tag: ev.action_tag || '',
              action_name: ev.action_name || '',
              action_value_action: actionValueAction,
              form_keys: formKeys,
              has_option: Boolean(ev.option),
              message_id: ev.message_id || '',
              sync_card: Boolean(reply.card),
              sync_toast: Boolean(reply.toast),
              elapsed_ms: Date.now() - startedAt,
            });
          }
        },
      });

      wsClient = new sdk.WSClient({
        appId: this.appId,
        appSecret: this.appSecret,
        domain: sdk.Domain?.Feishu ?? 0,
        loggerLevel: sdk.LoggerLevel?.warn ?? 2,
        onReady: () => {
          if (this.stopping || seq !== this._wsStartSeq) return;
          activeAttempt = 0;
          this.wsReady = true;
          this.lastWsError = null;
          this.logger.info?.('[LarkEventBus][native_ws] connected');
          this.emit('ready', { eventKey: 'native_ws' });
        },
        onReconnecting: () => {
          if (this.stopping || seq !== this._wsStartSeq) return;
          this.wsReady = false;
          this.logger.warn?.('[LarkEventBus][native_ws] reconnecting...');
        },
        onReconnected: () => {
          if (this.stopping || seq !== this._wsStartSeq) return;
          activeAttempt = 0;
          this.wsReady = true;
          this.lastWsError = null;
          this.logger.info?.('[LarkEventBus][native_ws] reconnected');
        },
        onError: (err) => {
          this.#handleNativeWsFailure(err, {
            seq,
            attempt: activeAttempt,
            wsClient,
            source: 'runtime',
          });
        },
      });

      this._wsClient = wsClient;
      await wsClient.start({ eventDispatcher });

      if (this.stopping || seq !== this._wsStartSeq) {
        try {
          wsClient.close?.({ force: true });
        } catch {
          // ignore ws close errors
        }
        if (this._wsClient === wsClient) {
          this._wsClient = null;
        }
      }
    } catch (err) {
      this.#handleNativeWsFailure(err, {
        seq,
        attempt: activeAttempt,
        wsClient,
        source: 'start',
      });
    }
  }

  #spawnConsumer(
    eventKey,
    emitName,
    attempt = 0,
    { optional = false, normalize = null, everReady = false } = {}
  ) {
    if (this.stopping) return;

    const existing = this.consumers.get(eventKey);
    if (existing?.restartTimer) {
      clearTimeout(existing.restartTimer);
    }

    const state = {
      eventKey,
      emitName,
      attempt,
      optional,
      normalize,
      everReady: Boolean(everReady),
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
      if (!optional) {
        this.#scheduleRestart(state);
      }
      return;
    }

    state.child = child;
    // CRITICAL INVARIANT: Keep stdin open! Do NOT call child.stdin.end() while running,
    // because stdin EOF immediately causes `lark-cli event consume` to exit.
    child.stdin?.on('error', () => {
      // Ignore EPIPE when child exits unexpectedly
    });

    const emitParsed = (parsed) => {
      if (parsed === null) return;
      const payload = typeof normalize === 'function' ? normalize(parsed) : parsed;
      this.emit(emitName, payload);
    };

    let stdoutBuffer = '';
    const stdoutDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk) => {
      stdoutBuffer += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
      let newlineIdx;
      while ((newlineIdx = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, newlineIdx);
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        emitParsed(parseNdjsonLine(line));
      }
    });

    let stderrBuffer = '';
    const stderrDecoder = new StringDecoder('utf8');
    const handleStderrLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      if (line.includes('[event] ready')) {
        state.ready = true;
        state.everReady = true;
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
            emitParsed(parseNdjsonLine(line));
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
          if (state.optional && !state.everReady) {
            this.logger.warn?.(
              `[LarkEventBus] ⚠️ 可选 CLI 事件监听 ${eventKey} 未能就绪即退出（code=${code}），底部菜单在无 appSecret 的 CLI 模式下不可用；请配置 appSecret 启用原生 WS 长连接。`
            );
            return;
          }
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
        this.#spawnConsumer(state.eventKey, state.emitName, nextAttempt, {
          optional: state.optional,
          normalize: state.normalize,
          everReady: state.everReady,
        });
      }
    }, delayMs);
    if (typeof state.restartTimer.unref === 'function') {
      state.restartTimer.unref();
    }
  }

  async stop() {
    this.stopping = true;
    this.started = false;
    this.wsReady = false;
    this._wsStartSeq += 1;

    if (this._wsRestartTimer) {
      clearTimeout(this._wsRestartTimer);
      this._wsRestartTimer = null;
    }

    if (this._wsClient) {
      const ws = this._wsClient;
      this._wsClient = null;
      try {
        ws.close?.({ force: true });
      } catch {
        // ignore ws close errors
      }
    }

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
