import {
  CASE_STATES,
  CARD_ACTIONS,
  IN_FLIGHT_CASE_STATES,
  INTENTS,
  TERMINAL_CASE_STATES,
  resolveProjectPath,
} from '../types.mjs';
import { reloadRepos } from '../config.mjs';
import { MessageDebouncer } from './debouncer.mjs';
import {
  buildSourceAppLink,
  enrichIncomingBatch,
  getCreateTimeMs,
} from '../lark/enricher.mjs';
import {
  fetchReverseTimelinePage,
  formatTimelineForPrompt,
  materializeSelectedWindow,
  parseLookupQuery,
  resolveLookupTarget,
  selectWindowMessages,
} from '../lark/lookup.mjs';
import {
  buildAuthAlertCard,
  buildClarifyCard,
  buildCompletedCard,
  buildDemandApprovalCard,
  buildErrorCard,
  buildProgressCard,
  buildRepoPickerCard,
  buildReplyReviewCard,
  buildTargetPickerCard,
  buildTaskPreviewCard,
  ensureCardWithinSizeLimit,
} from '../lark/cards.mjs';
import {
  buildCodeQaPrompt,
  buildDemandWindowPrompt,
  buildTriagePrompt,
} from '../agy/prompts.mjs';
import { writeClipboardWindows } from '../actions/clipboard.mjs';
import { createFeishuTask } from '../actions/task-writer.mjs';

const MEDIA_MESSAGE_TYPES = new Set([
  'image',
  'file',
  'audio',
  'video',
  'media',
  'merge_forward',
]);

const AUTH_ALERT_COOLDOWN_MS = 3600000;
const REFRESH_EXPIRY_WARN_MS = 12 * 3600 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const STOP_DRAIN_TIMEOUT_MS = 5000;

const NON_TERMINAL_STATES = Object.values(CASE_STATES).filter(
  (state) => !TERMINAL_CASE_STATES.has(state)
);

function parseJsonSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function getMsgId(msg) {
  return msg?.message_id || msg?.id || '';
}

function getMsgType(msg) {
  return msg?.message_type || msg?.msg_type || 'text';
}

function getSenderId(msg) {
  return msg?.sender_id || msg?.sender?.id || msg?.sender?.sender_id?.open_id || '';
}

function getSenderType(msg) {
  return msg?.sender_type || msg?.sender?.sender_type || 'user';
}

function extractSentMessageId(res) {
  const candidate =
    res?.data?.data?.message_id ??
    res?.data?.message_id ??
    res?.data?.data?.id ??
    res?.data?.id ??
    res?.message_id ??
    null;
  if (typeof candidate === 'string' && candidate.trim()) {
    return candidate.trim();
  }
  const stdout = typeof res?.stdout === 'string' ? res.stdout : '';
  const match = stdout.match(/\b(om_[A-Za-z0-9_-]+)\b/);
  return match ? match[1] : null;
}

function normalizeFormDueDate(rawVal) {
  if (typeof rawVal !== 'string') return rawVal;
  const trimmed = rawVal.trim();
  const m = trimmed.match(/^(\d{4}-\d{2}-\d{2})\s+[+-]\d{4}$/);
  return m ? m[1] : trimmed;
}

function hasNestedTaskError(errVal) {
  if (typeof errVal === 'string') return errVal.trim().length > 0;
  if (errVal && typeof errVal === 'object') return Object.keys(errVal).length > 0;
  return Boolean(errVal);
}

function formatAttachmentsSummary(enriched = {}) {
  const parts = [];
  for (const att of enriched.attachmentPreviews || []) {
    const label = att?.name || att?.key || att?.type || '附件';
    const preview = String(att?.previewText || att?.preview || att?.summary || '').trim();
    parts.push(preview ? `- **${label}**：${preview.slice(0, 120)}` : `- **${label}**`);
  }
  for (const doc of enriched.docExcerpts || []) {
    const label = doc?.title || doc?.url || '飞书文档';
    parts.push(`- **文档**：${label}`);
  }
  return parts.join('\n');
}

function buildInfoCard({ title, subtitle, template = 'blue', tagText, markdown, elements = [] }) {
  const bodyElements = [];
  if (markdown) {
    bodyElements.push({ tag: 'markdown', content: markdown });
  }
  bodyElements.push(...elements);

  const header = {
    title: { tag: 'plain_text', content: String(title || 'Joey Copilot') },
    template,
  };
  if (subtitle) {
    header.subtitle = { tag: 'plain_text', content: String(subtitle) };
  }
  if (tagText) {
    const tagColor =
      template === 'default' ? 'blue' : template === 'grey' ? 'neutral' : template;
    header.text_tag_list = [
      {
        tag: 'text_tag',
        text: { tag: 'plain_text', content: String(tagText) },
        color: tagColor,
      },
    ];
  }

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
    },
    header,
    body: {
      direction: 'vertical',
      vertical_spacing: 'medium',
      padding: '12px 12px 16px 12px',
      elements: bodyElements,
    },
  };
}

export class CopilotOrchestrator {
  constructor({
    config,
    configPath = resolveProjectPath('config', 'repos.json'),
    db,
    larkCli,
    uatQueue,
    eventBus,
    flagPoller = null,
    agyRunner,
    debouncer,
    writeClipboard = writeClipboardWindows,
    createTask = createFeishuTask,
    resourceDir = resolveProjectPath('data', 'resources'),
    logger = console,
  } = {}) {
    if (!config || !config.ownerOpenId) {
      throw new Error('CopilotOrchestrator requires config with ownerOpenId');
    }
    if (!db) {
      throw new Error('CopilotOrchestrator requires db');
    }
    if (!larkCli) {
      throw new Error('CopilotOrchestrator requires larkCli');
    }
    if (!agyRunner) {
      throw new Error('CopilotOrchestrator requires agyRunner');
    }

    this.config = config;
    this.configPath = configPath;
    this.db = db;
    this.larkCli = larkCli;
    this.uatQueue = uatQueue;
    this.eventBus = eventBus || null;
    this.flagPoller = flagPoller || null;
    this.agyRunner = agyRunner;
    this.writeClipboard = writeClipboard;
    this.createTask = createTask;
    this.resourceDir = resourceDir;
    this.logger = logger || console;

    this._started = false;
    this._listenersBound = false;
    this._authTimer = null;
    this._lastAuthAlertAt = 0;
    this._handledFlagMsgIds = new Set();
    this._activeCaseActions = new Set();
    this._inFlightTasks = new Set();

    this.debouncer =
      debouncer ||
      new MessageDebouncer({
        textMs: config?.debounce?.textMs ?? 8000,
        mediaMs: config?.debounce?.mediaMs ?? 15000,
        maxWaitMs: config?.debounce?.maxWaitMs ?? 45000,
        onFlush: (bucket) => this._trackTask(this.handleDebouncedFlush(bucket)),
        onError: (err, ctx) => {
          this.logger.error?.('[Orchestrator] debouncer flush error:', err?.message || err, ctx);
        },
      });

    const flagDebounceMs = config?.flagPoller?.flagDebounceMs ?? 0;
    this._flagDebouncer =
      flagDebounceMs > 0
        ? new MessageDebouncer({
            textMs: flagDebounceMs,
            mediaMs: flagDebounceMs,
            maxWaitMs: Math.max(flagDebounceMs * 3, flagDebounceMs),
            onFlush: (bucket) =>
              this._trackTask(
                this.handleDebouncedFlush({
                  ...bucket,
                  trigger: 'flag',
                })
              ),
            onError: (err, ctx) => {
              this.logger.error?.(
                '[Orchestrator] flag debouncer flush error:',
                err?.message || err,
                ctx
              );
            },
          })
        : null;

    this._onMessage = (msg) => {
      this._trackTask(
        this.handleMessage(msg).catch((err) => {
          this.logger.error?.('[Orchestrator] handleMessage error:', err?.message || err);
        })
      );
    };
    this._onCardAction = (ev) => {
      this._trackTask(
        this.handleCardAction(ev).catch((err) => {
          this.logger.error?.('[Orchestrator] handleCardAction error:', err?.message || err);
        })
      );
    };
    this._onFlagMessage = (msg) => {
      this._trackTask(
        this.handleFlagMessage(msg).catch((err) => {
          this.logger.error?.('[Orchestrator] handleFlagMessage error:', err?.message || err);
        })
      );
    };
  }

  _trackTask(promise) {
    const tracked = Promise.resolve(promise).finally(() => {
      this._inFlightTasks.delete(tracked);
    });
    this._inFlightTasks.add(tracked);
    return tracked;
  }

  _runUat(fn) {
    return this.uatQueue && typeof this.uatQueue.run === 'function' ? this.uatQueue.run(fn) : fn();
  }

  _bindListeners() {
    if (this._listenersBound) return;
    this._listenersBound = true;
    this.eventBus?.on?.('message', this._onMessage);
    this.eventBus?.on?.('card_action', this._onCardAction);
    this.flagPoller?.on?.('flag_message', this._onFlagMessage);
  }

  _unbindListeners() {
    if (!this._listenersBound) return;
    this._listenersBound = false;
    this.eventBus?.off?.('message', this._onMessage);
    this.eventBus?.off?.('card_action', this._onCardAction);
    this.flagPoller?.off?.('flag_message', this._onFlagMessage);
  }

  _recoverStaleInFlightCases() {
    const inFlight = this.db.listInFlightCases?.() || [];
    for (const c of inFlight) {
      if (!IN_FLIGHT_CASE_STATES.has(c.state)) continue;
      const { ok, caseData: updated } = this.db.transitionCase(
        c.case_id,
        [...IN_FLIGHT_CASE_STATES],
        { state: CASE_STATES.ERROR }
      );
      if (!ok) continue;
      this.db.appendAudit(c.case_id, 'startup_recovery_error', { previousState: c.state });
      if (updated?.inbox_card_msg_id) {
        this._trackTask(
          this._sendOrPatchCaseCard(
            updated,
            buildErrorCard({
              caseId: updated.case_id,
              title: '服务重启中断',
              errorMessage: '处理过程中服务发生重启或中断，请点击「重试分析」继续。',
              sourceAppLink: updated.source_app_link || '',
            })
          ).catch((err) => {
            this.logger.warn?.(
              `[Orchestrator] Startup recovery card patch failed for ${updated.case_id}:`,
              err?.message || err
            );
          })
        );
      }
    }
  }

  start() {
    if (this._started) return;
    this._started = true;

    try {
      this._recoverStaleInFlightCases();
    } catch (err) {
      this.logger.warn?.('[Orchestrator] Startup recovery check failed:', err?.message || err);
    }

    this._bindListeners();

    this.eventBus?.start?.();
    this.flagPoller?.start?.();

    const intervalMs = this.config.authCheckIntervalMs ?? 21600000;
    if (intervalMs > 0) {
      this._authTimer = setInterval(() => {
        this.checkAuthStatus({ alertOnFailure: true }).catch((err) => {
          this.logger.warn?.('[Orchestrator] periodic auth check error:', err?.message || err);
        });
      }, intervalMs);
      if (typeof this._authTimer.unref === 'function') {
        this._authTimer.unref();
      }
    }
  }

  async stop() {
    this._started = false;
    if (this._authTimer) {
      clearInterval(this._authTimer);
      this._authTimer = null;
    }

    this._unbindListeners();

    for (const deb of [this.debouncer, this._flagDebouncer]) {
      if (!deb) continue;
      if (typeof deb.flushAll === 'function') {
        try {
          await deb.flushAll();
        } catch (err) {
          this.logger.warn?.(
            '[Orchestrator] debouncer flushAll during stop failed:',
            err?.message || err
          );
        }
      }
      deb.dispose?.();
    }

    await this.flagPoller?.stop?.();

    if (this._inFlightTasks.size > 0) {
      let timeoutId = null;
      const timeoutPromise = new Promise((resolve) => {
        timeoutId = setTimeout(resolve, STOP_DRAIN_TIMEOUT_MS);
        if (typeof timeoutId.unref === 'function') {
          timeoutId.unref();
        }
      });
      await Promise.race([Promise.allSettled([...this._inFlightTasks]), timeoutPromise]);
      if (timeoutId) clearTimeout(timeoutId);
    }

    await this.eventBus?.stop?.();
    this.agyRunner?.dispose?.();
    this.db?.close?.();
  }

  _reloadReposSafe() {
    try {
      const repos = reloadRepos(this.configPath);
      this.config.repos = repos;
      return repos;
    } catch (err) {
      this.logger.warn?.(
        '[Orchestrator] reloadRepos failed, keeping cached repos:',
        err?.message || err
      );
      return Array.isArray(this.config.repos) ? this.config.repos : [];
    }
  }

  async _sendCardToOwner(card, idempotencyKey) {
    const safeCard = ensureCardWithinSizeLimit(card);
    const res = await this.larkCli.sendInteractiveCard({
      userId: this.config.ownerOpenId,
      card: safeCard,
      idempotencyKey,
    });
    if (!res || !res.ok) {
      this.logger.error?.(
        '[Orchestrator] sendInteractiveCard failed:',
        res?.error?.message || res?.stderr || 'unknown error'
      );
    }
    return {
      ok: Boolean(res?.ok),
      messageId: extractSentMessageId(res),
      res,
    };
  }

  async _sendOrPatchCaseCard(caseData, card) {
    const safeCard = ensureCardWithinSizeLimit(card);
    const cardMsgId = caseData?.inbox_card_msg_id;
    if (cardMsgId) {
      const patchRes = await this.larkCli.patchInteractiveCard({
        messageId: cardMsgId,
        card: safeCard,
      });
      if (patchRes?.ok) {
        return cardMsgId;
      }
      this.logger.warn?.(
        `[Orchestrator] patchInteractiveCard failed for ${cardMsgId}, falling back to send:`,
        patchRes?.error?.message || patchRes?.stderr || 'unknown error'
      );
    }

    const sent = await this._sendCardToOwner(safeCard);
    if (sent.messageId && caseData?.case_id) {
      this.db.updateCase(caseData.case_id, { inbox_card_msg_id: sent.messageId });
    }
    return sent.messageId;
  }

  async _sendPlainTextToOwner(text, idempotencyKey) {
    if (!text || typeof this.larkCli?.sendPlainText !== 'function') return;
    try {
      const res = await this.larkCli.sendPlainText({
        userId: this.config.ownerOpenId,
        text,
        idempotencyKey: idempotencyKey ? String(idempotencyKey).slice(0, 50) : undefined,
      });
      if (res && res.ok === false) {
        this.logger.warn?.(
          '[Orchestrator] sendPlainText failed:',
          res?.error?.message || res?.stderr || 'unknown error'
        );
      }
    } catch (err) {
      this.logger.warn?.('[Orchestrator] sendPlainText error:', err?.message || err);
    }
  }

  handleMessage(msg) {
    return this._trackTask(this._handleMessageInternal(msg));
  }

  async _handleMessageInternal(msg) {
    if (!msg || typeof msg !== 'object') return;

    // 1. Strict Authorization Gate: ignore bot self-loops
    const senderType = getSenderType(msg);
    if (senderType === 'bot') {
      return;
    }

    const senderId = getSenderId(msg);
    const chatType = msg.chat_type || '';
    const chatId = msg.chat_id || '';
    const msgType = getMsgType(msg);
    const rawText = typeof msg.content === 'string' ? msg.content.trim() : '';

    if (chatType === 'p2p') {
      if (senderId !== this.config.ownerOpenId) {
        this.logger.warn?.(
          `[Orchestrator] Ignored unauthorized p2p message from ${senderId || 'unknown'}`
        );
        return;
      }
    } else if (chatType === 'group') {
      // Group @Joey Gate (GATE-7): require bot mention OR matching active WAITING_MORE case
      const botOpenId = this.config.botOpenId || '';
      const hasMentionTarget =
        Array.isArray(msg.mentions) &&
        msg.mentions.some((m) => {
          const mentionId =
            m?.id?.open_id ?? m?.open_id ?? (typeof m?.id === 'string' ? m.id : '');
          if (botOpenId && mentionId === botOpenId) return true;
          return /joey/i.test(m?.name || m?.key || '');
        });
      const hasBotMention = hasMentionTarget || /@Joey\b/i.test(rawText);
      if (!hasBotMention) {
        const activeCase = chatId ? this.db.findActiveCaseByChat(chatId) : null;
        const matchesWaitingSender =
          activeCase &&
          activeCase.state === CASE_STATES.WAITING_MORE &&
          (!activeCase.source_sender_open_id ||
            !senderId ||
            activeCase.source_sender_open_id === senderId);
        if (!matchesWaitingSender) {
          return;
        }
      }
    } else {
      return;
    }

    const messageId = getMsgId(msg);
    if (!messageId) return;

    // 2. Deduplicate
    if (this.db.isMessageSeen(messageId)) {
      return;
    }
    this.db.markMessageSeen(messageId, chatId, senderId);

    // 3. Handle DM Slash Commands immediately without debouncing or agy
    if (
      chatType === 'p2p' &&
      msgType === 'text' &&
      /^\/(status|repos|auth|help)(?:\s|$)/i.test(rawText)
    ) {
      const cmd = rawText.split(/\s+/)[0].toLowerCase();
      await this._handleSlashCommand(cmd);
      return;
    }

    // 4. DM Lookup Trigger (colleague / group short-text search)
    if (
      chatType === 'p2p' &&
      msgType === 'text' &&
      typeof this.larkCli?.searchUsers === 'function'
    ) {
      const parsed = parseLookupQuery(rawText);
      if (parsed.isLookup) {
        await this._trackTask(this.handleLookupQuery(msg, parsed));
        return;
      }
    }

    // 5. Push to debouncer
    const hasMedia = MEDIA_MESSAGE_TYPES.has(msgType);
    const debounceKey = chatId
      ? `${chatId}:${senderId || 'anon'}`
      : `${senderId || messageId}`;

    this.debouncer.push(debounceKey, msg, { hasMedia });
  }

  async _sendAuthStatusCard() {
    const check = await this.checkAuthStatus({ alertOnFailure: false });
    const user = check.user || {};
    const bot = check.bot || {};
    const lines = [
      `- **Bot 身份**：${bot.available && bot.verified !== false ? '✅ 正常' : '❌ 异常'}（${bot.appName || bot.status || 'unknown'}）`,
      `- **User 身份（UAT）**：${check.ok ? '✅ 有效' : '⚠️ 需要重新授权'}`,
      `- **Token 状态**：\`${user.tokenStatus || (check.ok ? 'valid' : 'invalid')}\``,
    ];
    if (user.expiresAt) {
      lines.push(`- **Access Token 过期时间**：${user.expiresAt}`);
    }
    if (user.refreshExpiresAt) {
      lines.push(`- **Refresh Token 过期时间**：${user.refreshExpiresAt}`);
    }
    if (!check.ok) {
      lines.push('\n请在本地终端运行：\n```powershell\nlark-cli auth login\n```');
    }
    const card = buildInfoCard({
      title: '飞书鉴权状态',
      template: check.ok ? 'green' : 'red',
      tagText: '/auth',
      markdown: lines.join('\n'),
    });
    await this._sendCardToOwner(card);
    return check;
  }

  async _handleSlashCommand(cmd) {
    if (cmd === '/repos') {
      const repos = this._reloadReposSafe();
      const repoLines =
        repos.length > 0
          ? repos
              .map(
                (r, i) =>
                  `${i + 1}. **${r.label || r.id}** (\`${r.id}\`)\n   - 路径：\`${r.path}\`${r.hint ? `\n   - 说明：${r.hint}` : ''}`
              )
              .join('\n')
          : '暂未配置任何代码仓库。';
      const card = buildInfoCard({
        title: `已加载代码仓库（${repos.length}）`,
        template: 'blue',
        tagText: '/repos',
        markdown: repoLines,
      });
      await this._sendCardToOwner(card);
      return;
    }

    if (cmd === '/status') {
      const repos = this._reloadReposSafe();
      const recentCases = this.db.listRecentCases(10) || [];
      const activeStates = new Set([
        CASE_STATES.ENRICHING,
        CASE_STATES.TRIAGING,
        CASE_STATES.WAITING_MORE,
        CASE_STATES.PENDING_TARGET_PICK,
        CASE_STATES.PENDING_CLARIFY,
        CASE_STATES.PENDING_REPO_SELECT,
        CASE_STATES.PENDING_APPROVAL,
        CASE_STATES.ANALYZING_CODE,
        CASE_STATES.PENDING_REPLY_REVIEW,
        CASE_STATES.PENDING_TASK_CONFIRM,
      ]);
      const activeCount = recentCases.filter((c) => activeStates.has(c.state)).length;
      const flagQueueDepth = this._flagDebouncer?._buckets?.size ?? 0;
      const inFlightCount = this._inFlightTasks.size;
      const lines = [
        `- **运行状态**：在线`,
        `- **代码仓库**：${repos.length} 个已加载`,
        `- **UAT 队列待处理**：${this.uatQueue?.pending ?? 0}`,
        `- **进行中任务 (inFlight)**：${inFlightCount} 个`,
        `- **Flag 聚类队列 (flagQueue)**：${flagQueueDepth} 个`,
        `- **Flag 轮询**：${this.flagPoller ? `已启用（${this.config.flagPoller?.intervalMs ?? 60000} ms）` : '未启用'}`,
        `- **近期 Case（最近 10 条）**：${recentCases.length} 条，其中待处理 ${activeCount} 条`,
      ];
      if (recentCases.length > 0) {
        const preview = recentCases
          .slice(0, 5)
          .map(
            (c) =>
              `  - \`${c.case_id.slice(0, 8)}\` · ${c.state}${c.repo_id ? ` · ${c.repo_id}` : ''}`
          )
          .join('\n');
        lines.push(`\n**最近记录**\n${preview}`);
      }
      const card = buildInfoCard({
        title: 'Joey Copilot 运行状态',
        template: 'green',
        tagText: '/status',
        markdown: lines.join('\n'),
      });
      await this._sendCardToOwner(card);
      return;
    }

    if (cmd === '/auth') {
      await this._sendAuthStatusCard();
      return;
    }

    const helpMarkdown = [
      '**可用私聊指令**',
      '- `/status`：查看运行状态、队列深度、近期 Case 与仓库数量（同时热加载 `config/repos.json`）',
      '- `/repos`：热加载并列出所有已配置代码仓库',
      '- `/auth`：检测飞书 Bot 与 User（UAT）授权状态',
      '- `/help`：显示本帮助卡片',
      '',
      '**四种触发方式**',
      '1. 将同事聊天记录**合并转发**或直接转发给 Joey 私聊',
      '2. 私聊发送 **同事姓名 / 群名称**（如 `张三 E03报错` 或 `群:技术支持群`）自动提取近期诉求',
      '3. 在群聊中 **`@Joey`** 提问（所有审核卡仅私发给你，绝不群内回复）',
      '4. 在任意消息上点击 **收藏 / Flag**（定时轮询自动进入分拣）',
    ].join('\n');

    await this._sendCardToOwner(
      buildInfoCard({
        title: 'Joey Copilot 使用帮助',
        template: 'blue',
        tagText: '/help',
        markdown: helpMarkdown,
      })
    );
  }

  async handleLookupQuery(msg, parsed) {
    const chatId = msg?.chat_id || '';
    const senderId = getSenderId(msg);
    const messageId = getMsgId(msg);

    let caseData = this.db.createCase({
      state: CASE_STATES.ENRICHING,
      source_chat_id: chatId,
      source_msg_id: messageId,
      source_sender_open_id: senderId,
      source_app_link: '',
      payload: {
        trigger: 'lookup',
        lookupQuery: parsed,
        ownerNotes: '',
        messages: [msg],
      },
    });

    const caseId = caseData.case_id;
    this.db.appendAudit(caseId, 'lookup_started', {
      targetQuery: parsed?.targetQuery || '',
      explicitGroup: Boolean(parsed?.explicitGroup),
    });

    try {
      const progressCard = buildProgressCard({
        title: '正在查找会话对象',
        stageText: `⏳ 正在搜索「${parsed?.targetQuery || ''}」的近期会话...`,
        caseId,
      });
      const cardMsgId = await this._sendOrPatchCaseCard(caseData, progressCard);
      if (cardMsgId && cardMsgId !== caseData.inbox_card_msg_id) {
        caseData = this.db.updateCase(caseId, { inbox_card_msg_id: cardMsgId });
      }

      return await this._resolveAndRunLookup(caseData, parsed);
    } catch (err) {
      this.logger.error?.(`[Orchestrator] Lookup case ${caseId} failed:`, err?.message || err);
      const latest = this.db.getCase(caseId) || caseData;
      this.db.updateCase(caseId, { state: CASE_STATES.ERROR });
      this.db.appendAudit(caseId, 'lookup_error', err?.message || String(err));
      await this._sendOrPatchCaseCard(
        latest,
        buildErrorCard({
          caseId,
          title: '查找会话处理失败',
          errorMessage: err?.message || String(err),
          sourceAppLink: latest.source_app_link || '',
        })
      );
      return this.db.getCase(caseId);
    }
  }

  async _resolveAndRunLookup(caseData, parsed) {
    const caseId = caseData.case_id;
    const res = await resolveLookupTarget({
      targetQuery: parsed?.targetQuery,
      explicitGroup: Boolean(parsed?.explicitGroup),
      larkCli: this.larkCli,
      uatQueue: this.uatQueue,
    });

    if (res.status === 'error') {
      const errMsg = res.error?.message || '搜索会话对象失败';
      caseData = this.db.updateCase(caseId, { state: CASE_STATES.ERROR });
      this.db.appendAudit(caseId, 'lookup_error', errMsg);
      await this._sendOrPatchCaseCard(
        caseData,
        buildErrorCard({
          caseId,
          title: '查找会话对象失败',
          errorMessage: errMsg,
        })
      );
      return this.db.getCase(caseId);
    }

    if (res.status === 'not_found') {
      caseData = this.db.updateCase(caseId, { state: CASE_STATES.IGNORED });
      this.db.appendAudit(caseId, 'lookup_not_found', { targetQuery: parsed?.targetQuery || '' });
      await this._sendOrPatchCaseCard(
        caseData,
        buildCompletedCard({
          title: '未找到匹配的会话对象',
          detailMarkdown: `未能找到与「${parsed?.targetQuery || ''}」匹配的同事或群聊，请确认姓名或群名称后重试。`,
        })
      );
      return this.db.getCase(caseId);
    }

    if (res.status === 'no_p2p') {
      const label = res.target?.label || parsed?.targetQuery || '';
      caseData = this.db.updateCase(caseId, { state: CASE_STATES.IGNORED });
      this.db.appendAudit(caseId, 'lookup_no_p2p', {
        targetQuery: parsed?.targetQuery || '',
        label,
      });
      await this._sendOrPatchCaseCard(
        caseData,
        buildCompletedCard({
          title: '暂无私聊会话记录',
          detailMarkdown: `已匹配到同事 **${label}**，但当前没有历史私聊会话，无法拉取聊天记录（如需查群请使用 \`群:${parsed?.targetQuery || ''}\`）。`,
        })
      );
      return this.db.getCase(caseId);
    }

    if (res.status === 'ambiguous') {
      const candidates = Array.isArray(res.candidates) ? res.candidates : [];
      caseData = this.db.updateCase(caseId, {
        state: CASE_STATES.PENDING_TARGET_PICK,
        payload: {
          ...(caseData.payload || {}),
          lookupCandidates: candidates,
        },
      });
      this.db.appendAudit(caseId, 'lookup_ambiguous', {
        count: candidates.length,
        targetKind: res.targetKind || '',
      });
      await this._sendOrPatchCaseCard(
        caseData,
        buildTargetPickerCard({
          caseId,
          query: parsed?.targetQuery || '',
          candidates,
        })
      );
      return this.db.getCase(caseId);
    }

    return await this._runDemandWindowPipeline(caseData, res.target);
  }

  async _runDemandWindowPipeline(caseData, target, { extraMessagesCount = 0 } = {}) {
    const caseId = caseData.case_id;
    caseData = this.db.updateCase(caseId, {
      payload: {
        ...(caseData.payload || {}),
        lookupTarget: target,
      },
    });
    const payload = caseData.payload || {};
    const lookupCfg = this.config.lookup || {};
    const pageSize = lookupCfg.pageSize ?? 25;
    const baseMaxPages = lookupCfg.maxPages ?? 3;
    const baseMaxMessages = lookupCfg.maxMessages ?? 60;
    const maxLookbackDays = lookupCfg.maxLookbackDays ?? 7;
    const maxAttachmentBytes = lookupCfg.maxAttachmentBytes ?? 15728640;
    const maxAgeMs = maxLookbackDays * DAY_MS;

    const targetMaxMessages = baseMaxMessages + extraMessagesCount;
    const targetMaxPages = baseMaxPages + Math.ceil(extraMessagesCount / pageSize);

    const canReuseCached =
      extraMessagesCount > 0 &&
      Array.isArray(payload.lookupTimeline) &&
      payload.lookupTimeline.length > 0 &&
      payload.lookupTarget?.chatId === target?.chatId;

    let allTimeline = canReuseCached ? [...payload.lookupTimeline] : [];
    let pageToken = canReuseCached ? payload.lookupPageToken || '' : '';
    let hasMore = canReuseCached ? payload.lookupHasMore !== false : true;
    let fetchedPages = canReuseCached
      ? payload.lookupFetchedPages || Math.ceil(allTimeline.length / pageSize)
      : 0;
    let reachedLookbackCap = false;

    const evaluateLookback = () => {
      const validTimes = allTimeline.map(getCreateTimeMs).filter((t) => t > 0);
      if (validTimes.length > 0 && Date.now() - Math.min(...validTimes) > maxAgeMs) {
        reachedLookbackCap = true;
      }
    };
    evaluateLookback();

    const fetchNextPage = async () => {
      if (
        !hasMore ||
        fetchedPages >= targetMaxPages ||
        allTimeline.length >= targetMaxMessages ||
        reachedLookbackCap
      ) {
        return false;
      }

      const pageRes = await fetchReverseTimelinePage({
        chatId: target?.chatId,
        pageToken: pageToken || undefined,
        pageSize,
        larkCli: this.larkCli,
        uatQueue: this.uatQueue,
      });
      if (!pageRes.ok) {
        throw new Error(pageRes.error?.message || '拉取聊天记录失败');
      }

      fetchedPages += 1;
      hasMore = Boolean(pageRes.hasMore);
      pageToken = pageRes.pageToken || '';
      if (!pageToken) {
        hasMore = false;
      }

      const existingIds = new Set(allTimeline.map(getMsgId).filter(Boolean));
      for (const m of pageRes.messages) {
        const id = getMsgId(m);
        if (id && existingIds.has(id)) continue;
        if (id) existingIds.add(id);
        allTimeline.push(m);
      }

      evaluateLookback();
      return pageRes.messages.length > 0;
    };

    if (allTimeline.length === 0 || extraMessagesCount > 0) {
      await fetchNextPage();
    }

    if (allTimeline.length === 0) {
      const updated = this.db.updateCase(caseId, {
        state: CASE_STATES.IGNORED,
        payload: {
          ...payload,
          lookupTarget: target,
          lookupTimeline: [],
          lookupPageToken: '',
          lookupHasMore: false,
          lookupFetchedPages: fetchedPages,
          extraMessagesCount,
        },
      });
      this.db.appendAudit(caseId, 'lookup_empty_timeline');
      await this._sendOrPatchCaseCard(
        updated,
        buildCompletedCard({
          title: '未查询到近期聊天记录',
          detailMarkdown: `会话对象 **${target?.label || target?.chatId || ''}** 近期没有可用的聊天消息。`,
          sourceAppLink: buildSourceAppLink({
            chatId: target?.chatId,
            chatType: target?.kind === 'p2p' ? 'p2p' : 'group',
            senderOpenId: target?.userId,
          }),
        })
      );
      return this.db.getCase(caseId);
    }

    const repos = this._reloadReposSafe();
    let demand = null;
    let timeRangeLabel = '';
    let activeSlice = [];

    while (true) {
      const sliceCount =
        extraMessagesCount === 0 && fetchedPages <= 1
          ? Math.min(allTimeline.length, pageSize)
          : Math.min(allTimeline.length, targetMaxMessages);
      activeSlice = allTimeline.slice(0, sliceCount);

      const formatted = formatTimelineForPrompt(activeSlice, this.config.ownerOpenId);
      timeRangeLabel = formatted.timeRangeLabel;

      const rawFocus = String(payload.lookupQuery?.focusHint || '').trim();
      const rawNotes = String(payload.ownerNotes || '').trim();
      const demandFocusHint =
        rawFocus && rawNotes && rawFocus !== rawNotes
          ? `${rawFocus}\n${rawNotes}`
          : rawFocus || rawNotes;

      const prompt = buildDemandWindowPrompt({
        targetLabel: target?.label || target?.chatId || '',
        targetKind: target?.kind || 'p2p',
        timelineText: formatted.timelineText,
        repos,
        focusHint: demandFocusHint,
      });

      const demandRes = await this.agyRunner.extractDemandWindow(prompt);
      demand = demandRes?.structured ?? demandRes;
      if (!demand || !demand.decision) {
        throw new Error('agy extractDemandWindow returned invalid structured output without decision');
      }

      if (demand.decision === INTENTS.NEED_MORE_HISTORY) {
        const fetchedMore = await fetchNextPage();
        if (fetchedMore) {
          continue;
        }
      }
      break;
    }

    if (demand.decision === INTENTS.NO_ACTIVE_DEMAND) {
      const sourceAppLink = buildSourceAppLink({
        chatId: target?.chatId,
        chatType: target?.kind === 'p2p' ? 'p2p' : 'group',
        senderOpenId: target?.userId,
      });
      const updated = this.db.updateCase(caseId, {
        state: CASE_STATES.IGNORED,
        source_app_link: sourceAppLink,
        payload: {
          ...payload,
          demand,
          lookupTarget: target,
          lookupTimeline: allTimeline,
          lookupPageToken: pageToken,
          lookupHasMore: hasMore,
          lookupFetchedPages: fetchedPages,
          extraMessagesCount,
        },
      });
      this.db.appendAudit(caseId, 'demand_no_active_demand');
      await this._sendOrPatchCaseCard(
        updated,
        buildCompletedCard({
          title: '未发现待处理的有效需求',
          detailMarkdown:
            demand.problem_summary ||
            demand.demand_summary ||
            '近期聊天记录中未发现待处理的有效问题或需求。',
          sourceAppLink,
        })
      );
      return this.db.getCase(caseId);
    }

    const selectedMessages = selectWindowMessages(
      activeSlice,
      demand.start_message_id,
      demand.end_message_id
    );
    const enriched = await materializeSelectedWindow({
      selectedMessages,
      target,
      larkCli: this.larkCli,
      uatQueue: this.uatQueue,
      resourceDir: this.resourceDir,
      maxAttachmentBytes,
    });

    const attachmentsSummary = formatAttachmentsSummary(enriched);
    const recIds = Array.isArray(demand.recommended_repo_ids) ? demand.recommended_repo_ids : [];
    const repoById = new Map(repos.map((r) => [r.id, r]));
    const recRepos = recIds.map((id) => repoById.get(id)).filter(Boolean);
    const recommendedRepo = recRepos[0] || null;
    const alternativeRepos = recRepos.slice(1);
    const sourceAppLink = enriched.sourceAppLink || caseData.source_app_link || '';
    const effectiveTimeRange = demand.time_range_label || timeRangeLabel || '';
    const canLoadMore = hasMore && !reachedLookbackCap;

    const triageSnapshot = {
      intent:
        demand.decision === INTENTS.NEED_MORE_HISTORY ? INTENTS.READY_CODE_QA : demand.decision,
      summary: demand.demand_summary || demand.problem_summary || '',
      missing_info: Array.isArray(demand.missing_info) ? demand.missing_info : [],
      suggested_followup_reply: demand.suggested_followup_reply || '',
      task_draft: demand.task_draft || { summary: '', description: '', due_iso: '' },
      confidence: demand.confidence || 'MID',
    };

    caseData = this.db.updateCase(caseId, {
      source_app_link: sourceAppLink,
      triage_json: triageSnapshot,
      payload: {
        ...payload,
        enriched,
        demand,
        lookupTarget: target,
        lookupTimeline: allTimeline,
        lookupPageToken: pageToken,
        lookupHasMore: hasMore,
        lookupFetchedPages: fetchedPages,
        extraMessagesCount,
        recommendedRepoId: recommendedRepo?.id || '',
      },
    });
    this.db.appendAudit(caseId, 'demand_window_extracted', {
      decision: demand.decision,
      messageCount: selectedMessages.length,
      recommendedRepoId: recommendedRepo?.id || '',
    });

    if (demand.decision === INTENTS.READY_TASK) {
      caseData = this.db.updateCase(caseId, { state: CASE_STATES.PENDING_TASK_CONFIRM });
      await this._sendOrPatchCaseCard(
        caseData,
        buildTaskPreviewCard({
          caseId,
          taskDraft: demand.task_draft || {},
          sourceAppLink,
        })
      );
      return this.db.getCase(caseId);
    }

    if (demand.decision === INTENTS.NEED_CLARIFICATION) {
      caseData = this.db.updateCase(caseId, { state: CASE_STATES.PENDING_CLARIFY });
      await this._sendOrPatchCaseCard(
        caseData,
        buildClarifyCard({
          caseId,
          summary: demand.demand_summary || demand.problem_summary || '',
          missingInfo: demand.missing_info || [],
          suggestedFollowup: demand.suggested_followup_reply || '',
          sourceAppLink,
        })
      );
      return this.db.getCase(caseId);
    }

    // READY_CODE_QA or NEED_MORE_HISTORY cap fallback -> PENDING_APPROVAL
    caseData = this.db.updateCase(caseId, { state: CASE_STATES.PENDING_APPROVAL });
    await this._sendOrPatchCaseCard(
      caseData,
      buildDemandApprovalCard({
        caseId,
        targetLabel: target?.label || target?.chatId || '',
        targetKind: target?.kind || 'p2p',
        timeRangeLabel: effectiveTimeRange,
        messageCount: selectedMessages.length,
        problemSummary: demand.problem_summary || '',
        demandSummary: demand.demand_summary || '',
        attachmentsSummary,
        warnings: enriched.warnings || [],
        recommendedRepo,
        alternativeRepos,
        recommendationReason: demand.recommendation_reason || '',
        allRepos: repos,
        sourceAppLink,
        canLoadMore,
      })
    );
    return this.db.getCase(caseId);
  }

  _isFlagMarkedUnprocessed(messageId) {
    if (!this.db.isMessageSeen(messageId)) {
      return { shouldProcess: true, needsMark: true };
    }

    if (this._handledFlagMsgIds.has(messageId)) {
      return { shouldProcess: false, needsMark: false };
    }

    const existingCase = this.db.getCaseBySourceMsgId?.(messageId);
    if (existingCase) {
      return { shouldProcess: false, needsMark: false };
    }

    return { shouldProcess: true, needsMark: false };
  }

  handleFlagMessage(flagMsg) {
    return this._trackTask(this._handleFlagMessageInternal(flagMsg));
  }

  async _handleFlagMessageInternal(flagMsg) {
    if (!flagMsg || typeof flagMsg !== 'object') return;
    const messageId = getMsgId(flagMsg);
    if (!messageId) return;

    const { shouldProcess, needsMark } = this._isFlagMarkedUnprocessed(messageId);
    if (!shouldProcess) {
      return;
    }

    this._handledFlagMsgIds.add(messageId);
    if (needsMark) {
      this.db.markMessageSeen(messageId, flagMsg.chat_id || 'flag', getSenderId(flagMsg));
    }

    let hydratedMsg = flagMsg;
    const flagMsgType = getMsgType(flagMsg);
    const needsUserHydration =
      !flagMsg.content ||
      (MEDIA_MESSAGE_TYPES.has(flagMsgType) && !Array.isArray(flagMsg.resources));
    if (needsUserHydration && this.larkCli?.mgetMessages) {
      try {
        const mgetRes = await this._runUat(() =>
          this.larkCli.mgetMessages({
            messageIds: [messageId],
            as: 'user',
            downloadResources: true,
            cwd: this.resourceDir,
          })
        );
        const fetchedList = mgetRes?.data?.data?.messages ?? mgetRes?.data?.messages ?? [];
        if (mgetRes?.ok && Array.isArray(fetchedList) && fetchedList.length > 0) {
          hydratedMsg = { ...flagMsg, ...fetchedList[0], message_id: messageId };
        }
      } catch (err) {
        this.logger.warn?.('[Orchestrator] Flag message mget hydration failed:', err?.message || err);
      }
    }

    if (this._flagDebouncer) {
      const flagSenderId = getSenderId(hydratedMsg);
      const flagKey = `flag:${hydratedMsg.chat_id || 'unknown'}:${flagSenderId || messageId}`;
      this._flagDebouncer.push(flagKey, hydratedMsg, {
        hasMedia: MEDIA_MESSAGE_TYPES.has(getMsgType(hydratedMsg)),
      });
      return;
    }

    await this.handleDebouncedFlush({
      key: `flag:${messageId}`,
      messages: [hydratedMsg],
      hasMedia: MEDIA_MESSAGE_TYPES.has(getMsgType(hydratedMsg)),
      trigger: 'flag',
    });
  }

  handleDebouncedFlush(bucket) {
    return this._trackTask(this._handleDebouncedFlushInternal(bucket));
  }

  async _handleDebouncedFlushInternal({ key, messages = [], trigger = 'message' } = {}) {
    if (!Array.isArray(messages) || messages.length === 0) return null;

    const firstMsg = messages[0];
    const chatId = firstMsg.chat_id || '';
    const senderId = getSenderId(firstMsg);
    const rootMsgId = getMsgId(firstMsg);

    let caseData = trigger !== 'flag' && chatId ? this.db.findActiveCaseByChat(chatId) : null;
    let combinedMessages = messages;

    const canReuseWaiting =
      caseData &&
      caseData.state === CASE_STATES.WAITING_MORE &&
      (!caseData.source_sender_open_id || !senderId || caseData.source_sender_open_id === senderId);

    if (canReuseWaiting) {
      const prevMsgs = Array.isArray(caseData.payload?.messages) ? caseData.payload.messages : [];
      const seenIds = new Set(prevMsgs.map(getMsgId).filter(Boolean));
      const newOnes = messages.filter((m) => {
        const id = getMsgId(m);
        return !id || !seenIds.has(id);
      });
      combinedMessages = [...prevMsgs, ...newOnes];
      caseData = this.db.updateCase(caseData.case_id, {
        state: CASE_STATES.ENRICHING,
        payload: {
          ...(caseData.payload || {}),
          messages: combinedMessages,
        },
      });
    } else {
      caseData = this.db.createCase({
        state: CASE_STATES.ENRICHING,
        source_chat_id: chatId,
        source_msg_id: rootMsgId,
        source_sender_open_id: senderId,
        source_app_link: buildSourceAppLink({
          chatId,
          chatType: firstMsg.chat_type || '',
          senderOpenId: senderId,
        }),
        payload: {
          debounceKey: key || '',
          trigger,
          messages: combinedMessages,
          ownerNotes: '',
        },
      });
    }

    const caseId = caseData.case_id;
    this.db.appendAudit(caseId, 'batch_flushed', { count: combinedMessages.length, trigger });

    try {
      const progressCard = buildProgressCard({
        title: '正在处理新消息',
        stageText: '⏳ 正在拉取消息上下文、附件与关联飞书文档...',
        caseId,
      });

      const cardMsgId = await this._sendOrPatchCaseCard(caseData, progressCard);
      if (cardMsgId && cardMsgId !== caseData.inbox_card_msg_id) {
        caseData = this.db.updateCase(caseId, { inbox_card_msg_id: cardMsgId });
      }

      const enriched = await enrichIncomingBatch({
        batch: combinedMessages,
        larkCli: this.larkCli,
        uatQueue: this.uatQueue,
        resourceDir: this.resourceDir,
        maxAttachmentBytes: this.config.lookup?.maxAttachmentBytes ?? 15728640,
      });

      if (Array.isArray(enriched?.backfilledMessageIds)) {
        for (const bfId of enriched.backfilledMessageIds) {
          if (typeof bfId === 'string' && bfId.trim() && !this.db.isMessageSeen(bfId)) {
            this.db.markMessageSeen(bfId, chatId, senderId);
          }
        }
      }

      caseData = this.db.updateCase(caseId, {
        source_app_link: enriched.sourceAppLink || caseData.source_app_link || '',
        payload: {
          ...(caseData.payload || {}),
          messages: combinedMessages,
          enriched,
        },
      });

      return await this._triageAndRoute(caseData);
    } catch (err) {
      this.logger.error?.(`[Orchestrator] Case ${caseId} flush failed:`, err?.message || err);
      const latest = this.db.getCase(caseId) || caseData;
      this.db.updateCase(caseId, { state: CASE_STATES.ERROR });
      this.db.appendAudit(caseId, 'error', err?.message || String(err));
      await this._sendOrPatchCaseCard(
        latest,
        buildErrorCard({
          caseId,
          title: '消息处理失败',
          errorMessage: err?.message || String(err),
          sourceAppLink: latest.source_app_link || '',
        })
      );
      return this.db.getCase(caseId);
    }
  }

  async _triageAndRoute(caseData) {
    const caseId = caseData.case_id;
    const payload = caseData.payload || {};
    const enriched = payload.enriched || {};
    const sourceAppLink = caseData.source_app_link || enriched.sourceAppLink || '';

    caseData = this.db.updateCase(caseId, { state: CASE_STATES.TRIAGING });

    const triagePrompt = buildTriagePrompt({
      combinedText: enriched.combinedText || '',
      attachments: enriched.attachments || [],
      attachmentPreviews: enriched.attachmentPreviews || [],
      docExcerpts: enriched.docExcerpts || [],
      ownerNotes: payload.ownerNotes || '',
    });

    const triageResult = await this.agyRunner.triage(triagePrompt);
    const triage = triageResult?.structured ?? triageResult;
    if (!triage || !triage.intent) {
      throw new Error('agy triage returned invalid structured output without intent');
    }

    caseData = this.db.updateCase(caseId, { triage_json: triage });
    this.db.appendAudit(caseId, 'triage_completed', {
      intent: triage.intent,
      confidence: triage.confidence,
    });

    switch (triage.intent) {
      case INTENTS.WAIT_MORE: {
        caseData = this.db.updateCase(caseId, { state: CASE_STATES.WAITING_MORE });
        const waitingCard = buildInfoCard({
          title: '等待对方补充完整信息',
          subtitle: `Case: ${caseId}`,
          template: 'wathet',
          tagText: '等待中',
          markdown: `${triage.summary ? `**当前片段**：${triage.summary}\n\n` : ''}同事可能尚未发完，收到后续消息将自动合并继续分析。`,
        });
        await this._sendOrPatchCaseCard(caseData, waitingCard);
        break;
      }

      case INTENTS.IGNORE: {
        caseData = this.db.updateCase(caseId, { state: CASE_STATES.IGNORED });
        await this._sendOrPatchCaseCard(
          caseData,
          buildCompletedCard({
            title: '已自动忽略',
            detailMarkdown: triage.summary || '识别为闲聊或简单确认消息，无需处理。',
            sourceAppLink,
          })
        );
        break;
      }

      case INTENTS.NEED_CLARIFICATION: {
        caseData = this.db.updateCase(caseId, { state: CASE_STATES.PENDING_CLARIFY });
        await this._sendOrPatchCaseCard(
          caseData,
          buildClarifyCard({
            caseId,
            summary: triage.summary,
            missingInfo: triage.missing_info,
            suggestedFollowup: triage.suggested_followup_reply,
            sourceAppLink,
          })
        );
        break;
      }

      case INTENTS.READY_TASK: {
        caseData = this.db.updateCase(caseId, { state: CASE_STATES.PENDING_TASK_CONFIRM });
        await this._sendOrPatchCaseCard(
          caseData,
          buildTaskPreviewCard({
            caseId,
            taskDraft: triage.task_draft,
            sourceAppLink,
          })
        );
        break;
      }

      case INTENTS.READY_CODE_QA: {
        const repos = this._reloadReposSafe();
        caseData = this.db.updateCase(caseId, { state: CASE_STATES.PENDING_REPO_SELECT });
        await this._sendOrPatchCaseCard(
          caseData,
          buildRepoPickerCard({
            caseId,
            summary: triage.summary,
            repos,
            recommendedRepoId: payload.recommendedRepoId || '',
            sourceAppLink,
          })
        );
        break;
      }

      default:
        throw new Error(`Unsupported triage intent: ${String(triage.intent)}`);
    }

    return this.db.getCase(caseId);
  }

  _resolveCaseForCardAction(actionValue, event) {
    if (actionValue?.caseId) {
      return this.db.getCase(actionValue.caseId);
    }

    if (event?.message_id) {
      const byInbox = this.db.getCaseByInboxCardMsgId?.(event.message_id);
      if (byInbox) return byInbox;

      const recent = this.db.listRecentCases(200);
      const matched = recent.find((c) => c.inbox_card_msg_id === event.message_id);
      if (matched) return matched;
    }

    if (typeof event?.card_content === 'string') {
      const m = event.card_content.match(/Case:\s*([A-Za-z0-9_-]+)/);
      if (m) {
        return this.db.getCase(m[1]);
      }
    }

    return null;
  }

  async _analyzeCaseRepo(caseData, targetRepoId, nextOwnerNotes, allowedFromStates) {
    const caseId = caseData.case_id;
    const payload = caseData.payload || {};
    const enriched = payload.enriched || {};
    const sourceAppLink = caseData.source_app_link || enriched.sourceAppLink || '';

    let repos = Array.isArray(this.config.repos) ? this.config.repos : [];
    let repo = repos.find((r) => r.id === targetRepoId);
    if (!repo) {
      repos = this._reloadReposSafe();
      repo = repos.find((r) => r.id === targetRepoId);
    }
    if (!repo) {
      await this._sendOrPatchCaseCard(
        caseData,
        buildErrorCard({
          caseId,
          title: '未找到目标仓库',
          errorMessage: `仓库 \`${targetRepoId || ''}\` 未在 config/repos.json 中找到。`,
          sourceAppLink,
        })
      );
      return this.db.getCase(caseId);
    }

    const effectiveNotes =
      nextOwnerNotes !== undefined ? nextOwnerNotes : payload.ownerNotes || '';
    const transitionPatch = {
      state: CASE_STATES.ANALYZING_CODE,
      repo_id: repo.id,
    };
    if (nextOwnerNotes !== undefined) {
      transitionPatch.payload = {
        ...payload,
        ownerNotes: effectiveNotes,
      };
    }

    const { ok, caseData: current } = this.db.transitionCase(
      caseId,
      allowedFromStates,
      transitionPatch
    );
    if (!ok) {
      this.logger.info?.(
        `[Orchestrator] Ignored analyze transition for case ${caseId} from state ${caseData.state}`
      );
      return this.db.getCase(caseId);
    }

    const repoLabel = repo.label || repo.id;
    await this._sendOrPatchCaseCard(
      current,
      buildProgressCard({
        title: '正在分析代码',
        stageText: `⏳ 正在只读分析仓库 ${repoLabel}...`,
        caseId,
      })
    );

    const rawFocusHint = String(payload.lookupQuery?.focusHint || '').trim();
    const trimmedNotes = String(effectiveNotes || '').trim();
    const safeFocusHint =
      rawFocusHint &&
      (trimmedNotes === rawFocusHint || trimmedNotes.startsWith(`${rawFocusHint}\n`))
        ? ''
        : rawFocusHint;

    const prompt = buildCodeQaPrompt({
      combinedText: enriched.combinedText || '',
      attachments: enriched.attachments || [],
      attachmentPreviews: enriched.attachmentPreviews || [],
      docExcerpts: enriched.docExcerpts || [],
      repo,
      ownerNotes: effectiveNotes,
      focusHint: safeFocusHint,
    });

    const analysisRes = await this.agyRunner.analyzeCode({
      repoPath: repo.path,
      prompt,
      conversationId: current.agy_conversation_id || undefined,
    });

    const analysis = analysisRes?.structured ?? analysisRes;
    const nextConversationId = analysisRes?.conversationId ?? current.agy_conversation_id ?? null;

    const updated = this.db.updateCase(caseId, {
      state: CASE_STATES.PENDING_REPLY_REVIEW,
      repo_id: repo.id,
      agy_conversation_id: nextConversationId,
      analysis_json: analysis,
    });
    this.db.appendAudit(caseId, 'code_qa_completed', { repoId: repo.id });

    await this._sendOrPatchCaseCard(
      updated,
      buildReplyReviewCard({
        caseId,
        repoLabel,
        internalAnalysis: String(analysis?.internal_analysis || ''),
        evidenceFiles: analysis?.evidence_files || [],
        externalReplyDraft: analysis?.external_reply_draft || '',
        sourceAppLink,
        confidence: analysis?.confidence || '',
        checkedMacros: Array.isArray(analysis?.checked_macros) ? analysis.checked_macros : [],
        needsMoreInfo: Boolean(analysis?.needs_more_info),
        followupQuestions: Array.isArray(analysis?.followup_questions)
          ? analysis.followup_questions
          : [],
      })
    );

    return updated;
  }

  handleCardAction(event) {
    return this._trackTask(this._handleCardActionInternal(event));
  }

  async _handleCardActionInternal(event) {
    if (!event || typeof event !== 'object') return null;

    // Strict Authorization Gate: only ownerOpenId may interact with cards
    if (event.operator_id !== this.config.ownerOpenId) {
      this.logger.warn?.(
        `[Orchestrator] Ignored unauthorized card_action from operator ${event.operator_id || 'unknown'}`
      );
      return null;
    }

    const actionValue = parseJsonSafe(event.action_value) || {};
    const formValues = parseJsonSafe(event.form_value) || {};
    const action = actionValue.action || event.action_name || '';
    if (!action) {
      return null;
    }

    // Standalone auth alert card may not be bound to a case
    if (action === CARD_ACTIONS.RECHECK_AUTH) {
      return await this._sendAuthStatusCard();
    }

    const caseData = this._resolveCaseForCardAction(actionValue, event);
    if (!caseData) {
      this.logger.warn?.('[Orchestrator] card_action could not resolve target case:', event.message_id);
      return null;
    }

    const caseId = caseData.case_id;
    if (TERMINAL_CASE_STATES.has(caseData.state)) {
      this.logger.info?.(
        `[Orchestrator] Ignored card_action ${action} for terminal case ${caseId} (${caseData.state})`
      );
      return caseData;
    }

    if (this._activeCaseActions.has(caseId)) {
      this.logger.info?.(
        `[Orchestrator] Ignored concurrent card_action ${action} for in-flight case ${caseId}`
      );
      return this.db.getCase(caseId);
    }
    this._activeCaseActions.add(caseId);

    const payload = caseData.payload || {};
    const enriched = payload.enriched || {};
    const sourceAppLink = caseData.source_app_link || enriched.sourceAppLink || '';

    try {
      switch (action) {
        case CARD_ACTIONS.PICK_LOOKUP_TARGET: {
          const candidates = Array.isArray(payload.lookupCandidates)
            ? payload.lookupCandidates
            : [];
          const idx = Number(actionValue.candidateIndex);
          const candidate =
            Number.isInteger(idx) && idx >= 0 && idx < candidates.length
              ? candidates[idx]
              : actionValue.chatId || actionValue.userId
                ? {
                    kind: actionValue.kind || 'p2p',
                    chatId: actionValue.chatId || '',
                    userId: actionValue.userId || '',
                    label: actionValue.label || '',
                  }
                : null;

          if (!candidate) {
            throw new Error('所选会话对象已失效，请重新搜索');
          }

          if (candidate.kind === 'p2p' && !candidate.chatId) {
            const { ok, caseData: closed } = this.db.transitionCase(
              caseId,
              [CASE_STATES.PENDING_TARGET_PICK],
              { state: CASE_STATES.IGNORED }
            );
            if (!ok) break;
            this.db.appendAudit(caseId, 'lookup_no_p2p', { label: candidate.label || '' });
            await this._sendOrPatchCaseCard(
              closed,
              buildCompletedCard({
                title: '暂无私聊会话记录',
                detailMarkdown: `已选择同事 **${candidate.label || candidate.userId}**，但当前没有历史私聊会话，无法拉取聊天记录。`,
              })
            );
            break;
          }

          const { ok, caseData: current } = this.db.transitionCase(
            caseId,
            [CASE_STATES.PENDING_TARGET_PICK],
            { state: CASE_STATES.ENRICHING }
          );
          if (!ok) break;

          await this._sendOrPatchCaseCard(
            current,
            buildProgressCard({
              title: '正在拉取聊天记录',
              stageText: `⏳ 正在拉取「${candidate.label || candidate.chatId}」近期消息与诉求...`,
              caseId,
            })
          );
          await this._runDemandWindowPipeline(current, candidate);
          break;
        }

        case CARD_ACTIONS.LOAD_MORE_HISTORY: {
          if (!payload.lookupTarget) {
            throw new Error('缺少会话目标信息，无法往前加载更多聊天');
          }
          const { ok, caseData: current } = this.db.transitionCase(
            caseId,
            [CASE_STATES.PENDING_APPROVAL],
            { state: CASE_STATES.ENRICHING }
          );
          if (!ok) break;

          const nextExtra =
            (payload.extraMessagesCount || 0) + (this.config.lookup?.expandStep ?? 20);
          await this._sendOrPatchCaseCard(
            current,
            buildProgressCard({
              title: '正在加载更多聊天记录',
              stageText: '⏳ 正在往前扩展历史消息窗口并重新提取诉求...',
              caseId,
            })
          );
          await this._runDemandWindowPipeline(current, payload.lookupTarget, {
            extraMessagesCount: nextExtra,
          });
          break;
        }

        case CARD_ACTIONS.APPROVE_RECOMMENDED_REPO: {
          const guidance = String(formValues.extra_guidance ?? '').trim();
          const nextNotes = [payload.ownerNotes, guidance].filter(Boolean).join('\n');
          const targetRepoId =
            payload.recommendedRepoId || actionValue.repoId || caseData.repo_id || '';
          await this._analyzeCaseRepo(caseData, targetRepoId, nextNotes, [
            CASE_STATES.PENDING_APPROVAL,
          ]);
          break;
        }

        case CARD_ACTIONS.SELECT_REPO: {
          const targetRepoId = actionValue.repoId || caseData.repo_id;
          await this._analyzeCaseRepo(caseData, targetRepoId, undefined, [
            CASE_STATES.PENDING_REPO_SELECT,
            CASE_STATES.PENDING_APPROVAL,
            CASE_STATES.PENDING_REPLY_REVIEW,
            CASE_STATES.ERROR,
          ]);
          break;
        }

        case CARD_ACTIONS.REANALYZE: {
          const targetRepoId = actionValue.repoId || caseData.repo_id;
          if (!targetRepoId) {
            const { ok, caseData: initial } = this.db.transitionCase(
              caseId,
              [CASE_STATES.ERROR, CASE_STATES.PENDING_REPLY_REVIEW],
              { state: CASE_STATES.ENRICHING }
            );
            if (!ok) break;

            let currentCase = initial;
            await this._sendOrPatchCaseCard(
              currentCase,
              buildProgressCard({
                title: '正在重试处理',
                stageText: '⏳ 正在重新拉取上下文与分拣...',
                caseId,
              })
            );

            if (payload.trigger === 'lookup') {
              if (!payload.lookupTarget && payload.lookupQuery) {
                await this._resolveAndRunLookup(currentCase, payload.lookupQuery);
                break;
              }
              if (payload.lookupTarget) {
                await this._runDemandWindowPipeline(currentCase, payload.lookupTarget, {
                  extraMessagesCount: payload.extraMessagesCount || 0,
                });
                break;
              }
            }

            if (!payload.enriched && Array.isArray(payload.messages) && payload.messages.length > 0) {
              const nextEnriched = await enrichIncomingBatch({
                batch: payload.messages,
                larkCli: this.larkCli,
                uatQueue: this.uatQueue,
                resourceDir: this.resourceDir,
                maxAttachmentBytes: this.config.lookup?.maxAttachmentBytes ?? 15728640,
              });
              currentCase = this.db.updateCase(caseId, {
                source_app_link: nextEnriched.sourceAppLink || currentCase.source_app_link || '',
                payload: {
                  ...payload,
                  enriched: nextEnriched,
                },
              });
            }
            if (currentCase.payload?.enriched) {
              await this._triageAndRoute(currentCase);
              break;
            }
          }

          await this._analyzeCaseRepo(caseData, targetRepoId, undefined, [
            CASE_STATES.PENDING_REPLY_REVIEW,
            CASE_STATES.ERROR,
          ]);
          break;
        }

        case CARD_ACTIONS.SWITCH_REPO: {
          const repos = this._reloadReposSafe();
          const { ok, caseData: current } = this.db.transitionCase(
            caseId,
            [
              CASE_STATES.PENDING_APPROVAL,
              CASE_STATES.PENDING_REPLY_REVIEW,
              CASE_STATES.PENDING_REPO_SELECT,
              CASE_STATES.ERROR,
            ],
            {
              state: CASE_STATES.PENDING_REPO_SELECT,
              agy_conversation_id: null,
            }
          );
          if (!ok) break;

          await this._sendOrPatchCaseCard(
            current,
            buildRepoPickerCard({
              caseId,
              summary:
                payload.demand?.demand_summary ||
                current.triage?.summary ||
                enriched.combinedText?.slice(0, 200) ||
                '',
              repos,
              recommendedRepoId: payload.recommendedRepoId || '',
              sourceAppLink,
            })
          );
          break;
        }

        case CARD_ACTIONS.CONVERT_TO_TASK: {
          const demand = payload.demand || {};
          const triage = caseData.triage || {};
          const existingDraft = demand.task_draft?.summary
            ? demand.task_draft
            : triage.task_draft?.summary
              ? triage.task_draft
              : null;

          const taskDraft = {
            summary: String(
              existingDraft?.summary ||
                demand.demand_summary ||
                demand.problem_summary ||
                triage.summary ||
                enriched.combinedText ||
                '待办跟进'
            )
              .trim()
              .slice(0, 80),
            description: String(
              existingDraft?.description ||
                [demand.problem_summary, demand.demand_summary, enriched.combinedText]
                  .filter(Boolean)
                  .join('\n\n') ||
                triage.summary ||
                ''
            ).trim(),
            due_iso: String(existingDraft?.due_iso ?? existingDraft?.due ?? '').trim(),
          };

          const { ok, caseData: current } = this.db.transitionCase(
            caseId,
            [
              CASE_STATES.PENDING_APPROVAL,
              CASE_STATES.PENDING_REPO_SELECT,
              CASE_STATES.PENDING_CLARIFY,
              CASE_STATES.PENDING_REPLY_REVIEW,
              CASE_STATES.ERROR,
            ],
            {
              state: CASE_STATES.PENDING_TASK_CONFIRM,
              triage_json: {
                ...triage,
                task_draft: taskDraft,
              },
            }
          );
          if (!ok) break;

          await this._sendOrPatchCaseCard(
            current,
            buildTaskPreviewCard({
              caseId,
              taskDraft,
              sourceAppLink,
            })
          );
          break;
        }

        case CARD_ACTIONS.CONVERT_TO_CODE_QA: {
          const repos = this._reloadReposSafe();
          const { ok, caseData: current } = this.db.transitionCase(
            caseId,
            [
              CASE_STATES.PENDING_TASK_CONFIRM,
              CASE_STATES.PENDING_CLARIFY,
              CASE_STATES.PENDING_APPROVAL,
              CASE_STATES.ERROR,
            ],
            {
              state: CASE_STATES.PENDING_REPO_SELECT,
            }
          );
          if (!ok) break;

          await this._sendOrPatchCaseCard(
            current,
            buildRepoPickerCard({
              caseId,
              summary:
                payload.demand?.demand_summary ||
                current.triage?.summary ||
                enriched.combinedText?.slice(0, 200) ||
                '',
              repos,
              recommendedRepoId: payload.recommendedRepoId || current.repo_id || '',
              sourceAppLink,
            })
          );
          break;
        }

        case CARD_ACTIONS.CONFIRM_COPY_REPLY: {
          const { ok, caseData: current } = this.db.transitionCase(
            caseId,
            [CASE_STATES.PENDING_REPLY_REVIEW],
            { state: CASE_STATES.COMPLETED }
          );
          if (!ok) break;

          const rawFormReply =
            typeof formValues.reply_draft === 'string'
              ? formValues.reply_draft.trim()
              : typeof formValues.reply === 'string'
                ? formValues.reply.trim()
                : '';
          const originalDraft = String(caseData.analysis?.external_reply_draft ?? '');

          let textToCopy = rawFormReply || originalDraft;
          let detailMarkdown = '对外回复草稿已复制到 Windows 剪贴板，请直接粘贴发送给同事。';

          if (originalDraft.length > 900 && rawFormReply) {
            textToCopy = `${originalDraft}\n\n补充备注：${rawFormReply}`;
            detailMarkdown = '超长原文草稿已与补充修改意见合并，并复制到 Windows 剪贴板。';
          }

          await this.writeClipboard(textToCopy);
          this.db.appendAudit(caseId, 'reply_copied', { length: textToCopy.length });

          await this._sendOrPatchCaseCard(
            current,
            buildCompletedCard({
              title: '✅ 已复制到剪贴板',
              detailMarkdown,
              copyableText: textToCopy,
              sourceAppLink,
            })
          );
          await this._sendPlainTextToOwner(textToCopy, `copy-reply-${caseId}`);
          break;
        }

        case CARD_ACTIONS.COPY_FOLLOWUP: {
          const { ok, caseData: current } = this.db.transitionCase(
            caseId,
            [CASE_STATES.PENDING_CLARIFY],
            { state: CASE_STATES.COMPLETED }
          );
          if (!ok) break;

          const followupText =
            (typeof formValues.followup_reply === 'string' && formValues.followup_reply.trim()) ||
            String(caseData.triage?.suggested_followup_reply ?? '');

          await this.writeClipboard(followupText);
          this.db.appendAudit(caseId, 'followup_copied', { length: followupText.length });

          await this._sendOrPatchCaseCard(
            current,
            buildCompletedCard({
              title: '✅ 已复制到剪贴板',
              detailMarkdown: '追问话术已复制到 Windows 剪贴板，请直接粘贴发送给同事。',
              copyableText: followupText,
              sourceAppLink,
            })
          );
          await this._sendPlainTextToOwner(followupText, `copy-followup-${caseId}`);
          break;
        }

        case CARD_ACTIONS.RERUN_WITH_CONTEXT: {
          const extra = String(formValues.extra_context ?? formValues.context ?? '').trim();
          const nextNotes = [payload.ownerNotes, extra].filter(Boolean).join('\n');
          const { ok, caseData: updated } = this.db.transitionCase(
            caseId,
            [CASE_STATES.PENDING_CLARIFY, CASE_STATES.ERROR],
            {
              state: CASE_STATES.ENRICHING,
              payload: {
                ...payload,
                ownerNotes: nextNotes,
              },
            }
          );
          if (!ok) break;

          this.db.appendAudit(caseId, 'rerun_with_context', { addedLength: extra.length });

          await this._sendOrPatchCaseCard(
            updated,
            buildProgressCard({
              title: '正在结合补充信息重跑',
              stageText: '⏳ 正在结合补充上下文重新分拣与分析...',
              caseId,
            })
          );

          await this._triageAndRoute(updated);
          break;
        }

        case CARD_ACTIONS.CONFIRM_CREATE_TASK: {
          const { ok } = this.db.transitionCase(
            caseId,
            [CASE_STATES.PENDING_TASK_CONFIRM],
            { state: CASE_STATES.ENRICHING }
          );
          if (!ok) break;

          const normalizedFormValues = { ...formValues };
          const rawFormDesc = String(
            normalizedFormValues.description ?? normalizedFormValues.task_description ?? ''
          );
          const originalDesc = String(caseData.triage?.task_draft?.description ?? '');
          if (originalDesc.length > 900 && rawFormDesc.trim()) {
            const mergedDesc = `${originalDesc}\n\n补充说明：${rawFormDesc.trim()}`;
            normalizedFormValues.description = mergedDesc;
            normalizedFormValues.task_description = mergedDesc;
          } else if (!rawFormDesc.trim()) {
            normalizedFormValues.description = originalDesc;
            normalizedFormValues.task_description = originalDesc;
          }
          const rawSummary =
            normalizedFormValues.summary ?? normalizedFormValues.task_summary ?? '';
          if (!String(rawSummary).trim()) {
            const fallbackSummary = String(caseData.triage?.task_draft?.summary ?? '');
            normalizedFormValues.summary = fallbackSummary;
            normalizedFormValues.task_summary = fallbackSummary;
          }
          for (const dueKey of ['due', 'task_due', 'due_iso']) {
            if (normalizedFormValues[dueKey] !== undefined) {
              normalizedFormValues[dueKey] = normalizeFormDueDate(normalizedFormValues[dueKey]);
            }
          }

          const taskRes = await this.createTask({
            larkCli: this.larkCli,
            uatQueue: this.uatQueue,
            ownerOpenId: this.config.ownerOpenId,
            defaultTasklistGuid: this.config.defaultTasklistGuid || '',
            caseData,
            formValues: normalizedFormValues,
          });

          const nestedError = taskRes?.data?.data?.error;
          if ((taskRes && taskRes.ok === false) || hasNestedTaskError(nestedError)) {
            const errMsg =
              (typeof nestedError === 'string' ? nestedError : nestedError?.message) ||
              taskRes?.error?.message ||
              taskRes?.stderr ||
              '创建飞书任务失败';
            throw new Error(errMsg);
          }

          const taskObj =
            taskRes?.data?.data?.task ??
            taskRes?.data?.task ??
            taskRes?.data?.data ??
            taskRes?.data ??
            {};
          const taskSummary = String(
            normalizedFormValues.summary ||
              normalizedFormValues.task_summary ||
              taskObj.summary ||
              caseData.triage?.task_draft?.summary ||
              '待办任务'
          ).trim();
          const taskGuid = taskObj.guid || taskObj.task_id || '';
          const taskUrl = taskObj.url || '';

          const detailParts = [`**任务标题**：${taskSummary}`];
          if (taskGuid) detailParts.push(`**任务 ID**：\`${taskGuid}\``);
          if (taskUrl) detailParts.push(`[在飞书中查看任务](${taskUrl})`);

          const current = this.db.updateCase(caseId, {
            state: CASE_STATES.COMPLETED,
            payload: {
              ...payload,
              createdTask: taskObj,
            },
          });
          this.db.appendAudit(caseId, 'task_created', { guid: taskGuid, summary: taskSummary });

          await this._sendOrPatchCaseCard(
            current,
            buildCompletedCard({
              title: '✅ 飞书任务已创建',
              detailMarkdown: detailParts.join('\n'),
              sourceAppLink,
            })
          );
          break;
        }

        case CARD_ACTIONS.IGNORE: {
          const { ok, caseData: current } = this.db.transitionCase(
            caseId,
            NON_TERMINAL_STATES,
            { state: CASE_STATES.IGNORED }
          );
          if (!ok) break;

          this.db.appendAudit(caseId, 'ignored_by_owner');
          await this._sendOrPatchCaseCard(
            current,
            buildCompletedCard({
              title: '已忽略',
              detailMarkdown: '该会话已标记为忽略。',
              sourceAppLink,
            })
          );
          break;
        }

        default:
          this.logger.warn?.(`[Orchestrator] Unknown card action: ${action}`);
      }
    } catch (err) {
      this.logger.error?.(
        `[Orchestrator] card_action ${action} failed for case ${caseId}:`,
        err?.message || err
      );
      const latest = this.db.getCase(caseId) || caseData;
      this.db.updateCase(caseId, { state: CASE_STATES.ERROR });
      this.db.appendAudit(caseId, 'action_error', {
        action,
        message: err?.message || String(err),
      });
      await this._sendOrPatchCaseCard(
        latest,
        buildErrorCard({
          caseId,
          title: '操作执行失败',
          errorMessage: err?.message || String(err),
          sourceAppLink,
        })
      );
    } finally {
      this._activeCaseActions.delete(caseId);
    }

    return this.db.getCase(caseId);
  }

  async checkAuthStatus({ alertOnFailure = true } = {}) {
    const res = await this._runUat(() => this.larkCli.authStatus());
    const data = res?.data || {};
    const identities = data.identities || {};
    const user = identities.user || {};
    const bot = identities.bot || {};

    let reason = '';
    if (!res?.ok) {
      reason = res?.error?.message || res?.stderr || 'auth status 命令执行失败';
    } else if (!bot.available || bot.verified === false || (bot.status && bot.status !== 'ready')) {
      reason = bot.message || '飞书 Bot 授权不可用或未验证';
    } else if (!user.available || user.verified === false || (user.status && user.status !== 'ready')) {
      reason = user.message || '飞书 User 授权不可用或未验证';
    } else if (
      user.tokenStatus &&
      user.tokenStatus !== 'valid' &&
      user.tokenStatus !== 'needs_refresh'
    ) {
      reason = `飞书 User Token 状态异常: ${user.tokenStatus}`;
    } else if (user.refreshExpiresAt) {
      const refreshMs = Date.parse(user.refreshExpiresAt);
      if (Number.isFinite(refreshMs) && refreshMs - Date.now() < REFRESH_EXPIRY_WARN_MS) {
        reason = `飞书 User Refresh Token 即将过期（${user.refreshExpiresAt}）`;
      }
    }

    const ok = reason === '';
    if (ok) {
      this._lastAuthAlertAt = 0;
    } else if (alertOnFailure && Date.now() - this._lastAuthAlertAt >= AUTH_ALERT_COOLDOWN_MS) {
      this._lastAuthAlertAt = Date.now();
      await this._sendCardToOwner(buildAuthAlertCard({ message: reason }));
    }

    return { ok, reason, user, bot, raw: res };
  }
}
