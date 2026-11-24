import { CASE_STATES, CARD_ACTIONS, INTENTS, resolveProjectPath } from '../types.mjs';
import { reloadRepos } from '../config.mjs';
import { MessageDebouncer } from './debouncer.mjs';
import { enrichIncomingBatch, buildSourceAppLink } from '../lark/enricher.mjs';
import {
  buildAuthAlertCard,
  buildClarifyCard,
  buildCompletedCard,
  buildErrorCard,
  buildProgressCard,
  buildRepoPickerCard,
  buildReplyReviewCard,
  buildTaskPreviewCard,
} from '../lark/cards.mjs';
import { buildCodeQaPrompt, buildTriagePrompt } from '../agy/prompts.mjs';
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

    this.debouncer =
      debouncer ||
      new MessageDebouncer({
        textMs: config?.debounce?.textMs ?? 8000,
        mediaMs: config?.debounce?.mediaMs ?? 15000,
        maxWaitMs: config?.debounce?.maxWaitMs ?? 45000,
        onFlush: (bucket) => this.handleDebouncedFlush(bucket),
        onError: (err, ctx) => {
          this.logger.error?.('[Orchestrator] debouncer flush error:', err?.message || err, ctx);
        },
      });

    this._started = false;
    this._listenersBound = false;
    this._authTimer = null;
    this._lastAuthAlertAt = 0;
    this._handledFlagMsgIds = new Set();
    this._activeCaseActions = new Set();

    this._onMessage = (msg) => {
      this.handleMessage(msg).catch((err) => {
        this.logger.error?.('[Orchestrator] handleMessage error:', err?.message || err);
      });
    };
    this._onCardAction = (ev) => {
      this.handleCardAction(ev).catch((err) => {
        this.logger.error?.('[Orchestrator] handleCardAction error:', err?.message || err);
      });
    };
    this._onFlagMessage = (msg) => {
      this.handleFlagMessage(msg).catch((err) => {
        this.logger.error?.('[Orchestrator] handleFlagMessage error:', err?.message || err);
      });
    };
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

  start() {
    if (this._started) return;
    this._started = true;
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

    if (this.debouncer) {
      if (typeof this.debouncer.flushAll === 'function') {
        try {
          await this.debouncer.flushAll();
        } catch (err) {
          this.logger.warn?.('[Orchestrator] debouncer flushAll during stop failed:', err?.message || err);
        }
      }
      this.debouncer.dispose?.();
    }

    this.flagPoller?.stop?.();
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
      this.logger.warn?.('[Orchestrator] reloadRepos failed, keeping cached repos:', err?.message || err);
      return Array.isArray(this.config.repos) ? this.config.repos : [];
    }
  }

  async _sendCardToOwner(card, idempotencyKey) {
    const res = await this.larkCli.sendInteractiveCard({
      userId: this.config.ownerOpenId,
      card,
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
    const cardMsgId = caseData?.inbox_card_msg_id;
    if (cardMsgId) {
      const patchRes = await this.larkCli.patchInteractiveCard({
        messageId: cardMsgId,
        card,
      });
      if (patchRes?.ok) {
        return cardMsgId;
      }
      this.logger.warn?.(
        `[Orchestrator] patchInteractiveCard failed for ${cardMsgId}, falling back to send:`,
        patchRes?.error?.message || patchRes?.stderr || 'unknown error'
      );
    }

    const sent = await this._sendCardToOwner(card);
    if (sent.messageId && caseData?.case_id) {
      this.db.updateCase(caseData.case_id, { inbox_card_msg_id: sent.messageId });
    }
    return sent.messageId;
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    // 1. Strict Authorization Gate: ignore bot self-loops
    const senderType = getSenderType(msg);
    if (senderType === 'bot') {
      return;
    }

    const senderId = getSenderId(msg);
    const chatType = msg.chat_type || '';

    if (chatType === 'p2p') {
      if (senderId !== this.config.ownerOpenId) {
        this.logger.warn?.(`[Orchestrator] Ignored unauthorized p2p message from ${senderId || 'unknown'}`);
        return;
      }
    } else if (chatType === 'group') {
      // Group @Joey messages are accepted & aggregated; all Inbox cards go ONLY to ownerOpenId.
    } else {
      return;
    }

    const messageId = getMsgId(msg);
    if (!messageId) return;

    // 2. Deduplicate
    if (this.db.isMessageSeen(messageId)) {
      return;
    }
    this.db.markMessageSeen(messageId, msg.chat_id || '', senderId);

    // 3. Handle DM Slash Commands immediately without debouncing or agy
    const msgType = getMsgType(msg);
    const rawText = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (chatType === 'p2p' && msgType === 'text' && /^\/(status|repos|auth|help)(?:\s|$)/i.test(rawText)) {
      const cmd = rawText.split(/\s+/)[0].toLowerCase();
      await this._handleSlashCommand(cmd);
      return;
    }

    // 4. Push to debouncer
    const hasMedia = MEDIA_MESSAGE_TYPES.has(msgType);
    const chatId = msg.chat_id || '';
    const debounceKey = chatId
      ? `${chatId}:${senderId || 'anon'}`
      : `${senderId || messageId}`;

    this.debouncer.push(debounceKey, msg, { hasMedia });
  }

  async _handleSlashCommand(cmd) {
    if (cmd === '/repos') {
      const repos = this._reloadReposSafe();
      const repoLines =
        repos.length > 0
          ? repos.map((r, i) => `${i + 1}. **${r.label || r.id}** (\`${r.id}\`)\n   - 路径：\`${r.path}\`${r.hint ? `\n   - 说明：${r.hint}` : ''}`).join('\n')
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
        CASE_STATES.PENDING_CLARIFY,
        CASE_STATES.PENDING_REPO_SELECT,
        CASE_STATES.ANALYZING_CODE,
        CASE_STATES.PENDING_REPLY_REVIEW,
        CASE_STATES.PENDING_TASK_CONFIRM,
      ]);
      const activeCount = recentCases.filter((c) => activeStates.has(c.state)).length;
      const lines = [
        `- **运行状态**：在线`,
        `- **代码仓库**：${repos.length} 个已加载`,
        `- **UAT 队列待处理**：${this.uatQueue?.pending ?? 0}`,
        `- **Flag 轮询**：${this.flagPoller ? `已启用（${this.config.flagPoller?.intervalMs ?? 60000} ms）` : '未启用'}`,
        `- **近期 Case（最近 10 条）**：${recentCases.length} 条，其中待处理 ${activeCount} 条`,
      ];
      if (recentCases.length > 0) {
        const preview = recentCases
          .slice(0, 5)
          .map((c) => `  - \`${c.case_id.slice(0, 8)}\` · ${c.state}${c.repo_id ? ` · ${c.repo_id}` : ''}`)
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
      return;
    }

    const helpMarkdown = [
      '**可用私聊指令**',
      '- `/status`：查看运行状态、队列深度、近期 Case 与仓库数量（同时热加载 `config/repos.json`）',
      '- `/repos`：热加载并列出所有已配置代码仓库',
      '- `/auth`：检测飞书 Bot 与 User（UAT）授权状态',
      '- `/help`：显示本帮助卡片',
      '',
      '**三种触发方式**',
      '1. 将同事聊天记录**合并转发**或直接转发给 Joey 私聊',
      '2. 在群聊中 **`@Joey`** 提问（所有审核卡仅私发给你，绝不群内回复）',
      '3. 在任意消息上点击 **收藏 / Flag**（定时轮询自动进入分拣）',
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

  _isFlagMarkedUnprocessed(messageId) {
    if (!this.db.isMessageSeen(messageId)) {
      return { shouldProcess: true, needsMark: true };
    }

    // FlagPoller calls db.markMessageSeen(id, 'flag') prior to emitting 'flag_message'.
    // Allow processing only if seen_messages specifically recorded chat_id === 'flag',
    // not yet handled in this run, and no case has been created for this source_msg_id.
    if (this._handledFlagMsgIds.has(messageId)) {
      return { shouldProcess: false, needsMark: false };
    }

    if (this.db?.db && typeof this.db.db.prepare === 'function') {
      try {
        const seenRow = this.db.db
          .prepare('SELECT chat_id FROM seen_messages WHERE message_id = ? LIMIT 1')
          .get(messageId);
        if (!seenRow || seenRow.chat_id !== 'flag') {
          return { shouldProcess: false, needsMark: false };
        }
        const existingCase = this.db.db
          .prepare('SELECT case_id FROM cases WHERE source_msg_id = ? LIMIT 1')
          .get(messageId);
        if (existingCase) {
          return { shouldProcess: false, needsMark: false };
        }
        return { shouldProcess: true, needsMark: false };
      } catch {
        return { shouldProcess: false, needsMark: false };
      }
    }

    return { shouldProcess: false, needsMark: false };
  }

  async handleFlagMessage(flagMsg) {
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

    await this.handleDebouncedFlush({
      key: `flag:${messageId}`,
      messages: [hydratedMsg],
      hasMedia: MEDIA_MESSAGE_TYPES.has(getMsgType(hydratedMsg)),
      trigger: 'flag',
    });
  }

  async handleDebouncedFlush({ key, messages = [], trigger = 'message' } = {}) {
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
      });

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
      docExcerpts: enriched.docExcerpts || [],
      ownerNotes: payload.ownerNotes || '',
    });

    const triageResult = await this.agyRunner.triage(triagePrompt);
    const triage = triageResult?.structured ?? triageResult;
    if (!triage || !triage.intent) {
      throw new Error('agy triage returned invalid structured output without intent');
    }

    caseData = this.db.updateCase(caseId, { triage_json: triage });
    this.db.appendAudit(caseId, 'triage_completed', { intent: triage.intent, confidence: triage.confidence });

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
      if (this.db?.db && typeof this.db.db.prepare === 'function') {
        try {
          const row = this.db.db
            .prepare(
              'SELECT case_id FROM cases WHERE inbox_card_msg_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1'
            )
            .get(event.message_id);
          if (row?.case_id) {
            return this.db.getCase(row.case_id);
          }
        } catch {
          // Fall back to recent scan
        }
      }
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

  async handleCardAction(event) {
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

    const caseData = this._resolveCaseForCardAction(actionValue, event);
    if (!caseData) {
      this.logger.warn?.('[Orchestrator] card_action could not resolve target case:', event.message_id);
      return null;
    }

    const caseId = caseData.case_id;
    if (this._activeCaseActions.has(caseId)) {
      this.logger.info?.(`[Orchestrator] Ignored concurrent card_action ${action} for in-flight case ${caseId}`);
      return this.db.getCase(caseId);
    }
    this._activeCaseActions.add(caseId);

    const payload = caseData.payload || {};
    const enriched = payload.enriched || {};
    const sourceAppLink = caseData.source_app_link || enriched.sourceAppLink || '';

    try {
      switch (action) {
        case CARD_ACTIONS.SELECT_REPO:
        case CARD_ACTIONS.REANALYZE: {
          const targetRepoId = actionValue.repoId || caseData.repo_id;
          if (action === CARD_ACTIONS.REANALYZE && !targetRepoId) {
            let currentCase = this.db.updateCase(caseId, { state: CASE_STATES.ENRICHING });
            await this._sendOrPatchCaseCard(
              currentCase,
              buildProgressCard({
                title: '正在重试处理',
                stageText: '⏳ 正在重新拉取上下文与分拣...',
                caseId,
              })
            );
            if (!payload.enriched && Array.isArray(payload.messages) && payload.messages.length > 0) {
              const nextEnriched = await enrichIncomingBatch({
                batch: payload.messages,
                larkCli: this.larkCli,
                uatQueue: this.uatQueue,
                resourceDir: this.resourceDir,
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

          const repoLabel = repo.label || repo.id;
          let current = this.db.updateCase(caseId, {
            state: CASE_STATES.ANALYZING_CODE,
            repo_id: repo.id,
          });

          await this._sendOrPatchCaseCard(
            current,
            buildProgressCard({
              title: '正在分析代码',
              stageText: `⏳ 正在只读分析仓库 ${repoLabel}...`,
              caseId,
            })
          );

          const prompt = buildCodeQaPrompt({
            combinedText: enriched.combinedText || '',
            attachments: enriched.attachments || [],
            docExcerpts: enriched.docExcerpts || [],
            repo,
            ownerNotes: payload.ownerNotes || '',
          });

          const analysisRes = await this.agyRunner.analyzeCode({
            repoPath: repo.path,
            prompt,
            conversationId: current.agy_conversation_id || undefined,
          });

          const analysis = analysisRes?.structured ?? analysisRes;
          const nextConversationId =
            analysisRes?.conversationId ?? current.agy_conversation_id ?? null;

          current = this.db.updateCase(caseId, {
            state: CASE_STATES.PENDING_REPLY_REVIEW,
            repo_id: repo.id,
            agy_conversation_id: nextConversationId,
            analysis_json: analysis,
          });
          this.db.appendAudit(caseId, 'code_qa_completed', { repoId: repo.id });

          let internalAnalysisText = String(analysis?.internal_analysis || '');
          if (
            analysis?.needs_more_info &&
            Array.isArray(analysis?.followup_questions) &&
            analysis.followup_questions.length > 0
          ) {
            const qList = analysis.followup_questions.map((q) => `- ${q}`).join('\n');
            internalAnalysisText = internalAnalysisText
              ? `${internalAnalysisText}\n\n**待向同事补充确认**\n${qList}`
              : `**待向同事补充确认**\n${qList}`;
          }

          await this._sendOrPatchCaseCard(
            current,
            buildReplyReviewCard({
              caseId,
              repoLabel,
              internalAnalysis: internalAnalysisText,
              evidenceFiles: analysis?.evidence_files || [],
              externalReplyDraft: analysis?.external_reply_draft || '',
              sourceAppLink,
            })
          );
          break;
        }

        case CARD_ACTIONS.SWITCH_REPO: {
          const repos = this._reloadReposSafe();
          const current = this.db.updateCase(caseId, {
            state: CASE_STATES.PENDING_REPO_SELECT,
          });
          await this._sendOrPatchCaseCard(
            current,
            buildRepoPickerCard({
              caseId,
              summary: current.triage?.summary || enriched.combinedText?.slice(0, 200) || '',
              repos,
              sourceAppLink,
            })
          );
          break;
        }

        case CARD_ACTIONS.CONFIRM_COPY_REPLY: {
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
          const current = this.db.updateCase(caseId, { state: CASE_STATES.COMPLETED });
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
          break;
        }

        case CARD_ACTIONS.COPY_FOLLOWUP: {
          const followupText =
            (typeof formValues.followup_reply === 'string' && formValues.followup_reply.trim()) ||
            String(caseData.triage?.suggested_followup_reply ?? '');

          await this.writeClipboard(followupText);
          const current = this.db.updateCase(caseId, { state: CASE_STATES.COMPLETED });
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
          break;
        }

        case CARD_ACTIONS.RERUN_WITH_CONTEXT: {
          const extra = String(formValues.extra_context ?? formValues.context ?? '').trim();
          const nextNotes = [payload.ownerNotes, extra].filter(Boolean).join('\n');
          const updated = this.db.updateCase(caseId, {
            payload: {
              ...payload,
              ownerNotes: nextNotes,
            },
          });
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
          const normalizedFormValues = { ...formValues };
          const rawDesc =
            normalizedFormValues.description ?? normalizedFormValues.task_description ?? '';
          if (!String(rawDesc).trim()) {
            const fallbackDesc = String(caseData.triage?.task_draft?.description ?? '');
            normalizedFormValues.description = fallbackDesc;
            normalizedFormValues.task_description = fallbackDesc;
          }
          const rawSummary =
            normalizedFormValues.summary ?? normalizedFormValues.task_summary ?? '';
          if (!String(rawSummary).trim()) {
            const fallbackSummary = String(caseData.triage?.task_draft?.summary ?? '');
            normalizedFormValues.summary = fallbackSummary;
            normalizedFormValues.task_summary = fallbackSummary;
          }

          const taskRes = await this.createTask({
            larkCli: this.larkCli,
            uatQueue: this.uatQueue,
            ownerOpenId: this.config.ownerOpenId,
            defaultTasklistGuid: this.config.defaultTasklistGuid || '',
            caseData,
            formValues: normalizedFormValues,
          });

          if (taskRes && taskRes.ok === false) {
            throw new Error(taskRes.error?.message || taskRes.stderr || '创建飞书任务失败');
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
          const current = this.db.updateCase(caseId, { state: CASE_STATES.IGNORED });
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
      this.logger.error?.(`[Orchestrator] card_action ${action} failed for case ${caseId}:`, err?.message || err);
      const latest = this.db.getCase(caseId) || caseData;
      this.db.updateCase(caseId, { state: CASE_STATES.ERROR });
      this.db.appendAudit(caseId, 'action_error', { action, message: err?.message || String(err) });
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
    } else if (user.tokenStatus && user.tokenStatus !== 'valid') {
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
