import fs from 'node:fs';
import path from 'node:path';
import {
  BOT_MENU_KEYS,
  CASE_STATES,
  CARD_ACTIONS,
  DEFAULT_HANDOFF_DIR,
  DEFAULT_RESOURCE_DIR,
  IN_FLIGHT_CASE_STATES,
  INTENTS,
  SOURCE_KINDS,
  TERMINAL_CASE_STATES,
  resolveProjectPath,
} from '../types.mjs';
import { reloadRepos } from '../config.mjs';
import { MessageDebouncer } from './debouncer.mjs';
import {
  buildSourceAppLink,
  enrichIncomingBatch,
  extractFeishuDocUrls,
  extractFeishuSheetOrBaseUrls,
  getCreateTimeMs,
} from '../lark/enricher.mjs';
import {
  fetchReverseTimelinePage,
  formatTimelineForPrompt,
  materializeSelectedWindow,
  parseDmCommand,
  parseLookupBody,
  parseLookupQuery,
  resolveLookupTarget,
  selectWindowMessages,
} from '../lark/lookup.mjs';
import {
  buildAuthAlertCard,
  buildClarifyCard,
  buildColleagueQuickPickerCard,
  buildCompletedCard,
  buildDemandApprovalCard,
  buildErrorCard,
  buildNewChatConfirmCard,
  buildProgressCard,
  buildQuickCodeQaCard,
  buildQuickHandoffCard,
  buildReplyReviewCard,
  buildSupersededCard,
  buildTargetPickerCard,
  buildTaskPreviewCard,
  buildWaitingMoreCard,
  ensureCardWithinSizeLimit,
} from '../lark/cards.mjs';
import { formatUserError } from './user-errors.mjs';
import { getSourceAdapter } from './source-adapter.mjs';
import {
  buildCodeQaPrompt,
  buildDemandWindowPrompt,
  buildDirectChatPrompt,
  buildQuickTaskPrompt,
  buildTriagePrompt,
} from '../agy/prompts.mjs';
import {
  buildDeepHandoffPrompt,
  executeDeepHandoff,
  resolveRepoProjectSubdir,
} from '../agy/ide-handoff.mjs';
import {
  createGitBranchManager,
  formatBranchOptionLabel,
  getHeadCommitSha,
} from '../git/branches.mjs';
import { buildRepoReadOnlyIndex } from '../git/repo-index.mjs';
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

const PROGRESS_MIN_PATCH_INTERVAL_MS = 4000;
const PROGRESS_SAME_STAGE_INTERVAL_MS = 12000;
const AUTH_ALERT_CARD_KV_KEY = 'auth_alert_card_msg_id';

const QUICK_PANEL_TYPES = Object.freeze({
  COLLEAGUE_PICKER: 'colleague_picker',
  QUICK_CODE_QA: 'quick_code_qa',
  QUICK_TASK: 'quick_task',
  QUICK_HANDOFF: 'quick_handoff',
  CONFIRM_NEW_CHAT: 'confirm_new_chat',
});

const QUICK_PANEL_LABELS = Object.freeze({
  [QUICK_PANEL_TYPES.COLLEAGUE_PICKER]: '找同事 / 查群',
  [QUICK_PANEL_TYPES.QUICK_CODE_QA]: '快速查代码',
  [QUICK_PANEL_TYPES.QUICK_TASK]: '快速新建飞书任务',
  [QUICK_PANEL_TYPES.QUICK_HANDOFF]: '转交本机 IDE 深度排查',
  [QUICK_PANEL_TYPES.CONFIRM_NEW_CHAT]: '确认开启新对话',
});

const ACTION_TO_QUICK_PANEL_TYPE = Object.freeze({
  [CARD_ACTIONS.QUICK_PICK_RECENT_CONTACT]: QUICK_PANEL_TYPES.COLLEAGUE_PICKER,
  [CARD_ACTIONS.SUBMIT_QUICK_LOOKUP]: QUICK_PANEL_TYPES.COLLEAGUE_PICKER,
  [CARD_ACTIONS.SUBMIT_QUICK_CODE_QA]: QUICK_PANEL_TYPES.QUICK_CODE_QA,
  [CARD_ACTIONS.SUBMIT_QUICK_TASK]: QUICK_PANEL_TYPES.QUICK_TASK,
  [CARD_ACTIONS.SUBMIT_QUICK_HANDOFF]: QUICK_PANEL_TYPES.QUICK_HANDOFF,
  [CARD_ACTIONS.CONFIRM_NEW_CHAT]: QUICK_PANEL_TYPES.CONFIRM_NEW_CHAT,
  [CARD_ACTIONS.CANCEL_NEW_CHAT]: QUICK_PANEL_TYPES.CONFIRM_NEW_CHAT,
});

function quickPanelKvKey(panelType) {
  return `active_panel_msg_id:${panelType}`;
}

function formatToolStageChinese(toolName, stage, target = '', { isKnowledge = false } = {}) {
  const rawTool = String(toolName || '').trim().toLowerCase();
  const rawStage = String(stage || '').trim().toLowerCase();
  const rawTarget = typeof target === 'string' ? target.trim() : '';
  const targetText = rawTarget ? (path.basename(rawTarget) || rawTarget).slice(0, 48) : '';

  let category = rawStage || rawTool || 'analyzing';
  let label = isKnowledge ? '正在检索知识库' : '正在排查代码';
  if (/read_file|view_file|read/.test(rawTool)) {
    category = 'read_source';
    if (isKnowledge) {
      label = targetText ? `正在阅读文档 ${targetText}` : '正在阅读知识库文档';
    } else {
      label = targetText ? `正在精读源码 ${targetText}` : '正在精读源码';
    }
  } else if (/codegraph/.test(rawTool)) {
    category = 'codegraph';
    label = targetText ? `正在检索代码调用链（${targetText}）` : '正在检索代码调用链';
  } else if (/evo_search|evo_inspect|evo_/.test(rawTool)) {
    category = 'evo_memory';
    label = '正在检索历史排查经验';
  } else if (/grep|search|find/.test(rawTool)) {
    category = 'search_files';
    label = isKnowledge ? '正在定位关键文档段落' : '正在定位关键代码位置';
  } else if (/list_dir|ls/.test(rawTool)) {
    category = 'browse_tree';
    label = isKnowledge ? '正在浏览知识库目录' : '正在浏览仓库结构';
  } else if (/step_update|analyz|plan/.test(rawStage)) {
    category = 'analyze_logic';
    label = isKnowledge ? '正在整理知识库结论' : '正在分析代码逻辑';
  } else if (targetText) {
    label = isKnowledge ? `正在查阅 ${targetText}` : `正在排查 ${targetText}`;
  }
  return { category, label };
}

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

function postRawContentHasMedia(rawContent) {
  const obj = parseJsonSafe(rawContent);
  if (!obj || typeof obj !== 'object') return false;
  const candidates = [];
  if (obj.zh_cn && typeof obj.zh_cn === 'object') candidates.push(obj.zh_cn);
  if (obj.en_us && typeof obj.en_us === 'object') candidates.push(obj.en_us);
  if (Array.isArray(obj.content) || Array.isArray(obj.files)) candidates.push(obj);
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object' && (Array.isArray(val.content) || Array.isArray(val.files))) {
      candidates.push(val);
    }
  }
  for (const post of candidates) {
    if (Array.isArray(post.files) && post.files.length > 0) {
      return true;
    }
    if (Array.isArray(post.content)) {
      for (const para of post.content) {
        if (!Array.isArray(para)) continue;
        for (const el of para) {
          if (el && typeof el === 'object' && (el.tag === 'img' || el.tag === 'media')) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function isPlainTextOrPostWithoutMedia(msg, rawText) {
  const msgType = getMsgType(msg);
  if (msgType === 'text') return true;
  if (msgType === 'post') {
    const text = String(rawText || '').trim();
    if (!text) return false;
    if (text.startsWith('{') && parseJsonSafe(text)) return false;
    const hasResources = Array.isArray(msg?.resources) && msg.resources.length > 0;
    const hasRawMedia = postRawContentHasMedia(msg?.raw_content);
    const hasMediaTag =
      /\[(image|file|video|audio|media)(?::[^\]]*)?\]|!\[[^\]]*\]\([^)]+\)|<(?:img|image|file|media|audio|video)\b/i.test(
        text
      );
    return !hasResources && !hasRawMedia && !hasMediaTag;
  }
  return false;
}

function extractCaseSummaryForQuote(caseData) {
  if (!caseData || typeof caseData !== 'object') return '';
  const payload = caseData.payload || {};
  const demand = payload.demand || {};
  const analysis = caseData.analysis || {};
  const triage = caseData.triage || {};
  const parts = [];
  if (caseData.repo_id || payload.selectedRepoId) {
    parts.push(`关联仓库：${caseData.repo_id || payload.selectedRepoId}`);
  }
  const body =
    analysis.external_reply_draft ||
    analysis.internal_analysis ||
    demand.demand_summary ||
    demand.problem_summary ||
    triage.summary ||
    payload.enriched?.combinedText ||
    '';
  if (body) {
    parts.push(String(body).trim());
  }
  return parts.join('\n').slice(0, 1500);
}

function mergeEnrichedPayloads(prevEnriched = {}, addedEnriched = null, extraDocs = []) {
  const base = prevEnriched && typeof prevEnriched === 'object' ? prevEnriched : {};
  const added = addedEnriched && typeof addedEnriched === 'object' ? addedEnriched : null;
  const combinedText = [base.combinedText, added?.combinedText]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join('\n\n');
  const attachments = [
    ...(Array.isArray(base.attachments) ? base.attachments : []),
    ...(Array.isArray(added?.attachments) ? added.attachments : []),
  ];
  const attachmentPreviews = [
    ...(Array.isArray(base.attachmentPreviews) ? base.attachmentPreviews : []),
    ...(Array.isArray(added?.attachmentPreviews) ? added.attachmentPreviews : []),
  ];
  const docExcerpts = [
    ...(Array.isArray(base.docExcerpts) ? base.docExcerpts : []),
    ...(Array.isArray(added?.docExcerpts) ? added.docExcerpts : []),
    ...(Array.isArray(extraDocs) ? extraDocs : []),
  ];
  const rawMessages = [
    ...(Array.isArray(base.rawMessages) ? base.rawMessages : []),
    ...(Array.isArray(added?.rawMessages) ? added.rawMessages : []),
  ];
  const warnings = [
    ...(Array.isArray(base.warnings) ? base.warnings : []),
    ...(Array.isArray(added?.warnings) ? added.warnings : []),
  ];
  return {
    ...base,
    combinedText,
    attachments,
    attachmentPreviews,
    docExcerpts,
    rawMessages,
    warnings,
    sourceAppLink: base.sourceAppLink || added?.sourceAppLink || '',
  };
}

export function createSyncCardContext(timeoutMs = 2000) {
  let settled = false;
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    resolvePromise(null);
  }, timeoutMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    promise,
    isSettled() {
      return settled;
    },
    tryConsume(card, toast = null) {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        card: card || null,
        toast: toast || null,
      });
      return true;
    },
    finishEmpty() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(null);
    },
  };
}

function formatCaseSourceLabel(caseData, ownerOpenId = '') {
  const payload = caseData?.payload || {};
  const trigger = payload.trigger || '';

  if (trigger === 'lookup') {
    const targetLabel =
      payload.lookupTarget?.label || payload.lookupQuery?.targetQuery || '未知对象';
    const timeRange = payload.demand?.time_range_label || payload.timeRangeLabel || '';
    return timeRange ? `查找：${targetLabel}（${timeRange}）` : `查找：${targetLabel}`;
  }
  if (trigger === 'hash_qa') {
    return '快速查代码 (#)';
  }
  if (trigger === 'bang_task') {
    return '快速建待办 (!)';
  }
  if (trigger === 'tilde_handoff') {
    return '快速 IDE 深查 (~)';
  }
  if (trigger === 'quoted_followup') {
    return '引用追问';
  }

  const first = payload.messages?.[0] || {};
  const firstId = getMsgId(first);
  const hydratedFirst =
    (firstId &&
      Array.isArray(payload.enriched?.rawMessages) &&
      payload.enriched.rawMessages.find((m) => getMsgId(m) === firstId)) ||
    {};

  if (trigger === 'flag') {
    const sender =
      first.sender?.name ||
      first.sender_name ||
      hydratedFirst.sender?.name ||
      hydratedFirst.sender_name ||
      getSenderId(first) ||
      getSenderId(hydratedFirst) ||
      '未知同事';
    const rawCandidate =
      typeof first.create_time === 'string' && first.create_time.trim()
        ? first.create_time.trim()
        : typeof hydratedFirst.create_time === 'string'
          ? hydratedFirst.create_time.trim()
          : '';
    const ts = rawCandidate && !/^\d{10,}$/.test(rawCandidate) ? rawCandidate : '';
    return ts ? `收藏 Flag：${sender}（${ts}）` : `收藏 Flag：${sender}`;
  }

  const chatType = first.chat_type || hydratedFirst.chat_type || '';
  const isGroup =
    chatType === 'group' ||
    (!chatType &&
      Boolean(caseData?.source_chat_id) &&
      Boolean(caseData?.source_sender_open_id) &&
      Boolean(ownerOpenId) &&
      caseData.source_sender_open_id !== ownerOpenId);

  if (isGroup) {
    const sender =
      first.sender?.name ||
      first.sender_name ||
      hydratedFirst.sender?.name ||
      hydratedFirst.sender_name ||
      getSenderId(first) ||
      getSenderId(hydratedFirst) ||
      '';
    return sender ? `群聊 @Joey：${sender}` : '群聊 @Joey';
  }

  return getMsgType(first) === 'merge_forward' ? '私聊合并转发' : '私聊转发';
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
  let hiddenImageCount = 0;
  for (const att of enriched.attachmentPreviews || []) {
    const rawName = String(att?.name || att?.key || '').trim();
    const preview = String(att?.previewText || att?.preview || att?.summary || '').trim();
    const isImage =
      att?.type === 'image' ||
      att?.status === 'image' ||
      /^img_v\d+_/i.test(rawName);
    if (isImage) {
      if (preview) {
        parts.push(`- **图片附件**：${preview.slice(0, 120)}`);
      } else {
        hiddenImageCount += 1;
      }
      continue;
    }
    const label = att?.name || att?.key || att?.type || '附件';
    parts.push(preview ? `- **${label}**：${preview.slice(0, 120)}` : `- **${label}**`);
  }
  if (hiddenImageCount > 0) {
    parts.unshift(`- **图片附件**：共 ${hiddenImageCount} 张（代码分析时将一并读取）`);
  }
  for (const doc of enriched.docExcerpts || []) {
    const label = doc?.title || doc?.url || '飞书文档';
    parts.push(`- **文档**：${label}`);
  }
  return parts.join('\n');
}

function formatBranchDisplay(branch) {
  if (!branch) return '';
  if (branch.hasDivergedPeer) {
    return branch.source === 'origin'
      ? `origin/${branch.shortName} [@${branch.shortSha}]`
      : `${branch.shortName} [本地@${branch.shortSha}]`;
  }
  if (branch.source === 'origin') {
    return `origin/${branch.shortName}`;
  }
  return branch.shortName || branch.refShort || branch.ref || '';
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

function dedupeDocExcerpts(primary = [], secondary = []) {
  const result = [];
  const seen = new Set();
  for (const d of [
    ...(Array.isArray(primary) ? primary : []),
    ...(Array.isArray(secondary) ? secondary : []),
  ]) {
    if (!d) continue;
    const key = String(d.url || d.documentId || d.title || '').trim() || JSON.stringify(d);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(d);
  }
  return result;
}

const DEFAULT_MAINTENANCE_INTERVAL_MS = DAY_MS;
const PURE_MEDIA_DM_GUIDANCE =
  '直聊模式仅支持纯文本对话，暂无法直接查看图片、文件或转发消息。请点击底部菜单发起查代码、找消息或建任务，或先打开对应卡片后引用回复补充附件。';

function hasMeaningfulPostText(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('{') && parseJsonSafe(trimmed)) return false;
  const stripped = trimmed
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/<(?:img|image|file|media|audio|video|folder)\b[^>]*\/?>/gi, ' ')
    .replace(/\[(?:image|file|video|audio|media|merge_forward)(?::[^\]]*)?\]/gi, ' ')
    .trim();
  return stripped.length > 0;
}

function isUnquotedPureMediaDm(msg, rawText, isPlainText) {
  const msgType = getMsgType(msg);
  if (MEDIA_MESSAGE_TYPES.has(msgType)) {
    return true;
  }
  if (msgType === 'post' && !isPlainText) {
    return !hasMeaningfulPostText(rawText);
  }
  return false;
}

export function pruneDirectoryByTtl(dirPath, ttlDays, { nowMs = Date.now(), logger = null } = {}) {
  const result = { deletedFiles: 0, deletedDirs: 0 };
  if (
    typeof dirPath !== 'string' ||
    !dirPath.trim() ||
    typeof ttlDays !== 'number' ||
    !Number.isFinite(ttlDays) ||
    ttlDays < 0
  ) {
    return result;
  }
  const rootDir = path.resolve(dirPath);
  if (!fs.existsSync(rootDir)) {
    return result;
  }
  const cutoffMs = nowMs - ttlDays * DAY_MS;

  const walk = (currentDir, isRoot) => {
    let entries = [];
    try {
      entries = fs.readdirSync(currentDir);
    } catch (err) {
      logger?.warn?.(`[Maintenance] Failed to read directory "${currentDir}":`, err?.message || err);
      return;
    }

    for (const name of entries) {
      const fullPath = path.join(currentDir, name);
      let stat;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath, false);
        try {
          const remaining = fs.readdirSync(fullPath);
          if (remaining.length === 0) {
            fs.rmdirSync(fullPath);
            result.deletedDirs += 1;
          }
        } catch {
          // Ignore individual rmdir errors
        }
      } else if (stat.isFile() && stat.mtimeMs < cutoffMs) {
        try {
          fs.unlinkSync(fullPath);
          result.deletedFiles += 1;
        } catch (err) {
          logger?.warn?.(`[Maintenance] Failed to unlink "${fullPath}":`, err?.message || err);
        }
      }
    }

    if (isRoot) return;
  };

  walk(rootDir, true);
  return result;
}

const HUMAN_CASE_STATE_LABELS = Object.freeze({
  [CASE_STATES.ENRICHING]: '整理上下文中',
  [CASE_STATES.TRIAGING]: '识别意图中',
  [CASE_STATES.WAITING_MORE]: '等待补充消息',
  [CASE_STATES.PENDING_TARGET_PICK]: '待选会话对象',
  [CASE_STATES.PENDING_CLARIFY]: '待追问补充',
  [CASE_STATES.PENDING_REPO_SELECT]: '待选仓库',
  [CASE_STATES.PENDING_APPROVAL]: '待确认排查',
  [CASE_STATES.ANALYZING_CODE]: '排查代码中',
  [CASE_STATES.PENDING_REPLY_REVIEW]: '待确认回复',
  [CASE_STATES.PENDING_TASK_CONFIRM]: '待确认任务',
  [CASE_STATES.COMPLETED]: '已完成',
  [CASE_STATES.IGNORED]: '已忽略',
  [CASE_STATES.ERROR]: '处理异常',
});

function humanizeCaseState(state) {
  return HUMAN_CASE_STATE_LABELS[state] || String(state || '未知状态');
}

function buildBranchMismatchWarning({ headSha = '', targetBranch = null, repoLabel = '' } = {}) {
  const cleanHead = typeof headSha === 'string' ? headSha.trim().toLowerCase() : '';
  if (!cleanHead || !targetBranch) return '';
  const targetFull =
    typeof targetBranch.fullSha === 'string' ? targetBranch.fullSha.trim().toLowerCase() : '';
  const targetShort =
    typeof targetBranch.shortSha === 'string' ? targetBranch.shortSha.trim().toLowerCase() : '';
  const matched = targetFull
    ? cleanHead === targetFull
    : targetShort
      ? cleanHead.startsWith(targetShort)
      : true;
  if (matched) return '';

  const branchName = targetBranch.shortName || targetBranch.refShort || targetBranch.ref || '';
  const switchCmd =
    targetBranch.source === 'origin'
      ? `git checkout -b "${branchName}" "origin/${branchName}"`
      : `git switch "${branchName}"`;
  return (
    `⚠️ **主工作区 HEAD（\`${cleanHead.slice(0, 7)}\`）与目标分支 \`${branchName}\`${
      targetShort ? `（\`${targetShort}\`）` : ''
    }不一致！**\n` +
    `在 IDE 中修改或深查 ${repoLabel || '该仓库'} 前，请先确认是否需要切换分支：\`${switchCmd}\`（如当前工作区有未提交修改，请先 \`git stash\`）。`
  );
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
    gitManager = createGitBranchManager(),
    debouncer,
    writeClipboard = writeClipboardWindows,
    createTask = createFeishuTask,
    resourceDir = DEFAULT_RESOURCE_DIR,
    handoffDir = config?.ideHandoff?.handoffDir || DEFAULT_HANDOFF_DIR,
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
    this.gitManager = gitManager || createGitBranchManager();
    this.writeClipboard = writeClipboard;
    this.createTask = createTask;
    this.resourceDir = resourceDir;
    this.handoffDir = handoffDir;
    this.logger = logger || console;

    this._started = false;
    this._listenersBound = false;
    this._authTimer = null;
    this._startupAuthTimer = null;
    this._maintenanceTimer = null;
    this._lastAuthAlertAt = 0;
    this._handledFlagMsgIds = new Set();
    this._activeCaseActions = new Map();
    this._activeCasePromises = new Map();
    this._pendingSelectRepo = new Map();
    this._pendingBranchOrSubmit = new Map();
    this._cardPatchQueues = new Map();
    this._inFlightTasks = new Set();
    this._recentChatMessages = new Map();
    this._quickCardDrafts = new Map();
    this._activeQuickCardIds = new Set();
    this._pendingReactions = new Map();
    this._pendingReceiptReactions = new Map();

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
    this._onBotMenu = (ev) => {
      this._trackTask(
        this.handleBotMenu(ev).catch((err) => {
          this.logger.error?.('[Orchestrator] handleBotMenu error:', err?.message || err);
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
    this.eventBus?.on?.('bot_menu', this._onBotMenu);
    if (typeof this.eventBus?.setCardActionHandler === 'function') {
      this.eventBus.setCardActionHandler((ev) => this.handleCardActionSync(ev));
    }
    this.flagPoller?.on?.('flag_message', this._onFlagMessage);
  }

  _unbindListeners() {
    if (!this._listenersBound) return;
    this._listenersBound = false;
    this.eventBus?.off?.('message', this._onMessage);
    this.eventBus?.off?.('card_action', this._onCardAction);
    this.eventBus?.off?.('bot_menu', this._onBotMenu);
    this.eventBus?.setCardActionHandler?.(null);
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
              sourceLabel: formatCaseSourceLabel(updated, this.config.ownerOpenId),
              showHandoffButton: this._canOfferHandoffForCase(updated),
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

  runMaintenance({ nowMs = Date.now() } = {}) {
    const maintCfg = this.config.maintenance || {};
    const seenTtlDays =
      typeof maintCfg.seenTtlDays === 'number' && Number.isFinite(maintCfg.seenTtlDays) && maintCfg.seenTtlDays >= 0
        ? maintCfg.seenTtlDays
        : 30;
    const caseTtlDays =
      typeof maintCfg.caseTtlDays === 'number' && Number.isFinite(maintCfg.caseTtlDays) && maintCfg.caseTtlDays >= 0
        ? maintCfg.caseTtlDays
        : 90;
    const auditTtlDays =
      typeof maintCfg.auditTtlDays === 'number' && Number.isFinite(maintCfg.auditTtlDays) && maintCfg.auditTtlDays >= 0
        ? maintCfg.auditTtlDays
        : 90;
    const resourceTtlDays =
      typeof maintCfg.resourceTtlDays === 'number' &&
      Number.isFinite(maintCfg.resourceTtlDays) &&
      maintCfg.resourceTtlDays >= 0
        ? maintCfg.resourceTtlDays
        : 14;
    const handoffTtlDays =
      typeof maintCfg.handoffTtlDays === 'number' &&
      Number.isFinite(maintCfg.handoffTtlDays) &&
      maintCfg.handoffTtlDays >= 0
        ? maintCfg.handoffTtlDays
        : 30;

    let dbPruned = { seenDeleted: 0, casesDeleted: 0, auditDeleted: 0 };
    try {
      if (typeof this.db?.pruneExpiredData === 'function') {
        dbPruned = this.db.pruneExpiredData({ seenTtlDays, caseTtlDays, auditTtlDays });
      }
    } catch (err) {
      this.logger.warn?.('[Orchestrator] db.pruneExpiredData failed:', err?.message || err);
    }

    try {
      this.db?.checkpoint?.('PASSIVE');
    } catch (err) {
      this.logger.warn?.('[Orchestrator] db.checkpoint(PASSIVE) failed:', err?.message || err);
    }

    const resourcesPruned = pruneDirectoryByTtl(this.resourceDir, resourceTtlDays, {
      nowMs,
      logger: this.logger,
    });
    const effectiveHandoffDir =
      this.handoffDir || this.config.ideHandoff?.handoffDir || DEFAULT_HANDOFF_DIR;
    const handoffsPruned = pruneDirectoryByTtl(effectiveHandoffDir, handoffTtlDays, {
      nowMs,
      logger: this.logger,
    });

    if (
      dbPruned.seenDeleted > 0 ||
      dbPruned.casesDeleted > 0 ||
      dbPruned.auditDeleted > 0 ||
      resourcesPruned.deletedFiles > 0 ||
      handoffsPruned.deletedFiles > 0
    ) {
      this.logger.info?.(
        `[Orchestrator] Maintenance pruned db(seen=${dbPruned.seenDeleted}, cases=${dbPruned.casesDeleted}, audit=${dbPruned.auditDeleted}), resources=${resourcesPruned.deletedFiles}, handoffs=${handoffsPruned.deletedFiles}`
      );
    }

    return {
      db: dbPruned,
      resources: resourcesPruned,
      handoffs: handoffsPruned,
    };
  }

  start() {
    if (this._started) return;
    this._started = true;

    try {
      this._recoverStaleInFlightCases();
    } catch (err) {
      this.logger.warn?.('[Orchestrator] Startup recovery check failed:', err?.message || err);
    }

    try {
      this.runMaintenance();
    } catch (err) {
      this.logger.warn?.('[Orchestrator] Startup maintenance failed:', err?.message || err);
    }

    const maintIntervalMs =
      typeof this.config.maintenance?.intervalMs === 'number' &&
      Number.isFinite(this.config.maintenance.intervalMs)
        ? this.config.maintenance.intervalMs
        : DEFAULT_MAINTENANCE_INTERVAL_MS;
    if (maintIntervalMs > 0) {
      this._maintenanceTimer = setInterval(() => {
        try {
          this.runMaintenance();
        } catch (err) {
          this.logger.warn?.('[Orchestrator] Periodic maintenance error:', err?.message || err);
        }
      }, maintIntervalMs);
      if (typeof this._maintenanceTimer.unref === 'function') {
        this._maintenanceTimer.unref();
      }
    }

    Promise.resolve(
      this.gitManager?.cleanupOrphanWorktrees?.(this.config.repos || [], { logger: this.logger })
    ).catch((err) => {
      this.logger.warn?.('[Orchestrator] cleanupOrphanWorktrees error:', err?.message || err);
    });

    if (typeof this.gitManager?.prewarmRepoBranches === 'function') {
      const branchRepos = (this.config.repos || []).filter(
        (r) => r && getSourceAdapter(r).supportsBranches
      );
      if (branchRepos.length > 0) {
        Promise.resolve(this.gitManager.prewarmRepoBranches(branchRepos)).catch((err) => {
          this.logger.warn?.('[Orchestrator] Startup prewarmRepoBranches error:', err?.message || err);
        });
      }
    }

    this._bindListeners();

    this.eventBus?.start?.();
    this.flagPoller?.start?.();

    if (this.larkCli?.fastPatcher?.isEnabled?.()) {
      void this.larkCli.fastPatcher.getTenantAccessToken().catch(() => {});
    }

    const intervalMs = this.config.authCheckIntervalMs ?? 21600000;
    if (intervalMs > 0) {
      const startupDelayMs =
        typeof this.config.startupAuthCheckDelayMs === 'number'
          ? this.config.startupAuthCheckDelayMs
          : 5000;
      if (startupDelayMs > 0) {
        this._startupAuthTimer = setTimeout(() => {
          this._startupAuthTimer = null;
          if (!this._started) return;
          this.checkAuthStatus({ alertOnFailure: true }).catch((err) => {
            this.logger.warn?.('[Orchestrator] startup auth self-check error:', err?.message || err);
          });
        }, startupDelayMs);
        if (typeof this._startupAuthTimer.unref === 'function') {
          this._startupAuthTimer.unref();
        }
      }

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
    if (this._startupAuthTimer) {
      clearTimeout(this._startupAuthTimer);
      this._startupAuthTimer = null;
    }
    if (this._authTimer) {
      clearInterval(this._authTimer);
      this._authTimer = null;
    }
    if (this._maintenanceTimer) {
      clearInterval(this._maintenanceTimer);
      this._maintenanceTimer = null;
    }

    this._unbindListeners();
    this._pendingSelectRepo.clear();
    this._pendingBranchOrSubmit.clear();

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

    if (this._inFlightTasks.size > 0) {
      let postDisposeTimer = null;
      const postDisposeTimeout = new Promise((resolve) => {
        postDisposeTimer = setTimeout(resolve, 2500);
        if (typeof postDisposeTimer.unref === 'function') {
          postDisposeTimer.unref();
        }
      });
      await Promise.race([Promise.allSettled([...this._inFlightTasks]), postDisposeTimeout]);
      if (postDisposeTimer) clearTimeout(postDisposeTimer);
    }

    this._cardPatchQueues.clear();
    this._recentChatMessages.clear();
    this._quickCardDrafts.clear();
    this._activeQuickCardIds.clear();
    this._pendingReceiptReactions.clear();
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

  _canOfferHandoffForCase(caseData, explicitRepo = null) {
    if (explicitRepo) {
      return Boolean(getSourceAdapter(explicitRepo).supportsIdeHandoff);
    }
    const payload = caseData?.payload || {};
    const firstTriageRepoId = Array.isArray(caseData?.triage?.recommended_repo_ids)
      ? caseData.triage.recommended_repo_ids[0]
      : '';
    const targetRepoId =
      caseData?.repo_id ||
      payload.selectedRepoId ||
      payload.recommendedRepoId ||
      firstTriageRepoId ||
      '';
    if (!targetRepoId) return false;
    let repos = Array.isArray(this.config.repos) ? this.config.repos : [];
    let repo = repos.find((r) => r.id === targetRepoId);
    if (!repo) {
      repos = this._reloadReposSafe();
      repo = repos.find((r) => r.id === targetRepoId);
    }
    if (!repo) return false;
    return Boolean(getSourceAdapter(repo).supportsIdeHandoff);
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

  _enqueueCaseCardPatch(caseId, taskFn) {
    if (!caseId) {
      return taskFn();
    }
    const prev = this._cardPatchQueues.get(caseId) || Promise.resolve();
    const next = prev.catch(() => {}).then(taskFn);
    const tail = next.finally(() => {
      if (this._cardPatchQueues.get(caseId) === tail) {
        this._cardPatchQueues.delete(caseId);
      }
    });
    this._cardPatchQueues.set(caseId, tail);
    return next;
  }

  async _sendOrPatchCaseCard(
    caseData,
    card,
    { allowTerminal = false, syncContext = null, toast = null } = {}
  ) {
    const caseId = caseData?.case_id;
    if (syncContext && !syncContext.isSettled()) {
      const latest = caseId ? this.db.getCase(caseId) : null;
      if (!allowTerminal && latest?.state === CASE_STATES.IGNORED) {
        return latest.inbox_card_msg_id || null;
      }

      const safeCard = ensureCardWithinSizeLimit(card);
      const cardMsgId = latest?.inbox_card_msg_id || caseData?.inbox_card_msg_id || null;
      const hasPendingQueue = Boolean(caseId && this._cardPatchQueues.has(caseId));
      if (syncContext.tryConsume(safeCard, toast)) {
        if (allowTerminal && hasPendingQueue && cardMsgId) {
          this._trackTask(
            this._enqueueCaseCardPatch(caseId, async () => {
              const newest = caseId ? this.db.getCase(caseId) : null;
              const targetMsgId = newest?.inbox_card_msg_id || cardMsgId;
              if (!targetMsgId) return null;
              const patchRes = await this.larkCli.patchInteractiveCard({
                messageId: targetMsgId,
                card: safeCard,
              });
              if (!patchRes?.ok) {
                this.logger.warn?.(
                  `[Orchestrator] Safety patchInteractiveCard failed for ${targetMsgId}:`,
                  patchRes?.error?.message || patchRes?.stderr || 'unknown error'
                );
              }
              return targetMsgId;
            }).catch(() => {})
          );
        }
        return cardMsgId;
      }
    }

    return this._enqueueCaseCardPatch(caseId, async () => {
      const latest = caseId ? this.db.getCase(caseId) : null;
      if (!allowTerminal && latest?.state === CASE_STATES.IGNORED) {
        return latest.inbox_card_msg_id || null;
      }

      const safeCard = ensureCardWithinSizeLimit(card);
      const cardMsgId = latest?.inbox_card_msg_id || caseData?.inbox_card_msg_id;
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
      if (sent.messageId && caseId) {
        this.db.updateCase(caseId, { inbox_card_msg_id: sent.messageId });
        if (cardMsgId && cardMsgId !== sent.messageId) {
          this._supersedeCardAsync(cardMsgId, {
            title: '历史卡片已失效',
            subtitle: formatCaseSourceLabel(latest || caseData, this.config.ownerOpenId),
            reason: '该事项已更新为新卡片，本历史卡片已失效，请使用最新卡片继续操作。',
          });
        }
      }
      return sent.messageId;
    });
  }

  _getActiveQuickPanelMsgId(panelType) {
    if (!panelType) return '';
    try {
      return String(this.db?.getKv?.(quickPanelKvKey(panelType)) || '').trim();
    } catch {
      return '';
    }
  }

  _setActiveQuickPanelMsgId(panelType, messageId) {
    const clean = typeof messageId === 'string' ? messageId.trim() : '';
    if (!panelType || !clean) return;
    try {
      this.db?.setKv?.(quickPanelKvKey(panelType), clean);
    } catch {
      // Non-fatal persistence failure
    }
  }

  async _patchSupersededCard(messageId, card) {
    const cleanId = typeof messageId === 'string' ? messageId.trim() : '';
    if (!cleanId || typeof this.larkCli?.patchInteractiveCard !== 'function') return false;
    try {
      const res = await this.larkCli.patchInteractiveCard({
        messageId: cleanId,
        card: ensureCardWithinSizeLimit(card),
      });
      if (!res?.ok) {
        this.logger.warn?.(
          `[Orchestrator] Failed to patch superseded card ${cleanId}:`,
          res?.error?.message || res?.stderr || 'unknown error'
        );
        return false;
      }
      return true;
    } catch (err) {
      this.logger.warn?.(
        `[Orchestrator] Superseded card patch error for ${cleanId}:`,
        err?.message || err
      );
      return false;
    }
  }

  _supersedeCardAsync(messageId, { title, subtitle = '', reason } = {}) {
    const cleanId = typeof messageId === 'string' ? messageId.trim() : '';
    if (!cleanId) return;
    const supersededCard = ensureCardWithinSizeLimit(
      buildSupersededCard({ title, subtitle, reason })
    );
    this._trackTask(this._patchSupersededCard(cleanId, supersededCard));
  }

  async _sendQuickPanelCard(panelType, card) {
    const prevMsgId = this._getActiveQuickPanelMsgId(panelType);
    const sent = await this._sendCardToOwner(card);
    if (sent?.ok && sent.messageId) {
      this._setActiveQuickPanelMsgId(panelType, sent.messageId);
      if (prevMsgId && prevMsgId !== sent.messageId) {
        const alreadyCase = Boolean(this.db.getCaseByInboxCardMsgId?.(prevMsgId));
        const alreadyDone = Boolean(this.db.isMessageSeen?.(`panel_done:${prevMsgId}`));
        if (!alreadyCase && !alreadyDone) {
          this._quickCardDrafts.delete(prevMsgId);
          this._supersedeCardAsync(prevMsgId, {
            title: `${QUICK_PANEL_LABELS[panelType] || '操作面板'} · 已失效`,
            reason: '已打开新的同类操作面板，本卡片已失效，请使用最新卡片操作。',
          });
        }
      }
    }
    return sent;
  }

  async _rejectStaleCard({ messageId = '', title, subtitle = '', reason, toastText, syncContext = null } = {}) {
    const supersededCard = ensureCardWithinSizeLimit(
      buildSupersededCard({ title, subtitle, reason })
    );
    const toast = { type: 'warning', content: toastText || '该面板已失效，请使用最新卡片' };
    const consumed = Boolean(syncContext?.tryConsume(supersededCard, toast));
    if (!consumed && messageId) {
      await this._patchSupersededCard(messageId, supersededCard);
    }
    return true;
  }

  async _rejectIfStaleQuickPanel(panelType, cardMsgId, syncContext = null) {
    const cleanId = typeof cardMsgId === 'string' ? cardMsgId.trim() : '';
    if (!panelType || !cleanId) return false;
    const activeMsgId = this._getActiveQuickPanelMsgId(panelType);
    if (!activeMsgId || activeMsgId === cleanId) return false;
    this.logger.info?.(
      `[Orchestrator] Rejected stale quick-panel callback (${panelType}) on ${cleanId} (active=${activeMsgId})`
    );
    await this._rejectStaleCard({
      messageId: cleanId,
      title: `${QUICK_PANEL_LABELS[panelType] || '操作面板'} · 已失效`,
      reason: '已打开新的同类操作面板，本卡片已失效，请使用最新卡片操作。',
      toastText: '该面板已失效，请使用最新卡片',
      syncContext,
    });
    return true;
  }

  async _sendPlainTextToOwner(text, idempotencyKey) {
    if (!text || typeof this.larkCli?.sendPlainText !== 'function') {
      return { ok: false, messageId: null, res: null };
    }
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
      return {
        ok: Boolean(res?.ok !== false),
        messageId: extractSentMessageId(res),
        res,
      };
    } catch (err) {
      this.logger.warn?.('[Orchestrator] sendPlainText error:', err?.message || err);
      return { ok: false, messageId: null, res: null };
    }
  }

  _cacheChatMessage(messageId, text) {
    const id = typeof messageId === 'string' ? messageId.trim() : '';
    const content = typeof text === 'string' ? text.trim() : '';
    if (!id || !content) return;
    if (this._recentChatMessages.has(id)) {
      this._recentChatMessages.delete(id);
    }
    this._recentChatMessages.set(id, content.slice(0, 1500));
    if (this._recentChatMessages.size > 100) {
      const oldestKey = this._recentChatMessages.keys().next().value;
      if (oldestKey !== undefined) {
        this._recentChatMessages.delete(oldestKey);
      }
    }
  }

  _saveQuickCardDraft(cardMsgId, draft) {
    const id = typeof cardMsgId === 'string' ? cardMsgId.trim() : '';
    if (!id || !draft) return;
    if (this._quickCardDrafts.has(id)) {
      this._quickCardDrafts.delete(id);
    }
    this._quickCardDrafts.set(id, draft);
    if (this._quickCardDrafts.size > 50) {
      const oldestKey = this._quickCardDrafts.keys().next().value;
      if (oldestKey !== undefined) {
        this._quickCardDrafts.delete(oldestKey);
      }
    }
  }

  async _resolveQuotedMessageText(parentId) {
    const cleanId = typeof parentId === 'string' ? parentId.trim() : '';
    if (!cleanId) return '';

    const linkedCase = this.db.getCaseByInboxCardMsgId?.(cleanId);
    if (linkedCase) {
      const summary = extractCaseSummaryForQuote(linkedCase);
      if (summary) {
        return summary;
      }
    }

    const cached = this._recentChatMessages.get(cleanId);
    if (cached) {
      return cached;
    }

    if (typeof this.larkCli?.mgetMessages !== 'function') {
      return '';
    }
    try {
      const res = await this.larkCli.mgetMessages({
        messageIds: [cleanId],
        as: 'bot',
        downloadResources: false,
      });
      const list = res?.data?.data?.messages ?? res?.data?.messages ?? [];
      if (res?.ok && Array.isArray(list) && list.length > 0) {
        const item = list[0];
        const raw = item?.content;
        let text = typeof raw === 'string' ? raw.trim() : '';
        if (text.startsWith('{')) {
          const parsed = parseJsonSafe(text);
          if (typeof parsed?.text === 'string' && parsed.text.trim()) {
            text = parsed.text.trim();
          }
        }
        if (text) {
          this._cacheChatMessage(cleanId, text);
          return text.slice(0, 1500);
        }
      }
    } catch {
      // Non-fatal quoted message fetch fallback
    }
    return '';
  }

  async _fetchDocExcerptsForText(text) {
    const docUrls = extractFeishuDocUrls(text).slice(0, 2);
    const docExcerpts = [];
    if (docUrls.length === 0 || typeof this.larkCli?.fetchDoc !== 'function') {
      return docExcerpts;
    }
    for (const url of docUrls) {
      try {
        const docRes = await this._runUat(() => this.larkCli.fetchDoc({ url }));
        if (docRes?.ok) {
          const docObj =
            docRes.data?.data?.document ??
            docRes.data?.document ??
            docRes.data?.data ??
            docRes.data;
          const rawContent =
            typeof docObj?.content === 'string'
              ? docObj.content
              : typeof docObj === 'string'
                ? docObj
                : !docRes.data && typeof docRes.stdout === 'string'
                  ? docRes.stdout
                  : '';
          if (rawContent) {
            docExcerpts.push({
              url,
              documentId: docObj?.document_id || '',
              excerpt: rawContent.slice(0, 4000),
              truncated: rawContent.length > 4000,
            });
          }
        }
      } catch {
        // Non-fatal doc fetch
      }
    }
    return docExcerpts;
  }

  async _addReceiptReaction(messageId, emojiType = '') {
    const cleanId = typeof messageId === 'string' ? messageId.trim() : '';
    const effectiveEmoji =
      typeof emojiType === 'string' && emojiType.trim()
        ? emojiType.trim()
        : typeof this.config?.directChat?.thinkingEmoji === 'string'
          ? this.config.directChat.thinkingEmoji.trim()
          : 'THINKING';
    if (!cleanId || !effectiveEmoji || typeof this.larkCli?.addMessageReaction !== 'function') {
      return '';
    }
    try {
      const r = await this.larkCli.addMessageReaction({
        messageId: cleanId,
        emojiType: effectiveEmoji,
      });
      return r?.ok && r.reactionId ? r.reactionId : '';
    } catch (err) {
      this.logger.warn?.('[Orchestrator] addMessageReaction failed:', err?.message || err);
      return '';
    }
  }

  async _removeReceiptReaction(messageId, reactionId) {
    const cleanId = typeof messageId === 'string' ? messageId.trim() : '';
    const cleanReaction = typeof reactionId === 'string' ? reactionId.trim() : '';
    if (!cleanId || !cleanReaction || typeof this.larkCli?.deleteMessageReaction !== 'function') {
      return;
    }
    try {
      await this.larkCli.deleteMessageReaction({ messageId: cleanId, reactionId: cleanReaction });
    } catch (err) {
      this.logger.warn?.('[Orchestrator] deleteMessageReaction failed:', err?.message || err);
    }
  }

  async _withMessageReaction(messageId, fn, emojiType = '') {
    const reactionId = await this._addReceiptReaction(messageId, emojiType);
    try {
      return await fn();
    } finally {
      if (reactionId) {
        await this._removeReceiptReaction(messageId, reactionId);
      }
    }
  }

  async _clearPendingReactionsForMessages(messages = []) {
    if (!Array.isArray(messages) || this._pendingReceiptReactions.size === 0) return;
    for (const m of messages) {
      const id = getMsgId(m);
      if (!id || !this._pendingReceiptReactions.has(id)) continue;
      const reactionId = this._pendingReceiptReactions.get(id);
      this._pendingReceiptReactions.delete(id);
      await this._removeReceiptReaction(id, reactionId);
    }
  }

  handleBotMenu(event) {
    return this._trackTask(this._handleBotMenuInternal(event));
  }

  async _handleBotMenuInternal(event) {
    if (!event || typeof event !== 'object') return null;
    if (event.operator_id !== this.config.ownerOpenId) {
      this.logger.warn?.(
        `[Orchestrator] Ignored unauthorized bot_menu from ${event.operator_id || 'unknown'}`
      );
      return null;
    }

    const eventId = typeof event.event_id === 'string' ? event.event_id.trim() : '';
    const dedupId = eventId ? `menu:${eventId}` : '';
    if (dedupId && this.db.isMessageSeen(dedupId)) {
      return null;
    }

    const rawTs = Number(event.timestamp);
    if (Number.isFinite(rawTs) && rawTs > 0) {
      const eventTimeMs = rawTs < 1e12 ? rawTs * 1000 : rawTs;
      const ageMs = Date.now() - eventTimeMs;
      if (ageMs > 60_000) {
        if (dedupId) {
          this.db.markMessageSeen(dedupId, 'bot_menu', event.operator_id);
        }
        this.logger.warn?.(
          `[Orchestrator] Dropped stale replayed bot_menu event (key=${event.event_key || 'unknown'}, ageMs=${ageMs})`
        );
        return null;
      }
    }

    if (dedupId) {
      this.db.markMessageSeen(dedupId, 'bot_menu', event.operator_id);
    }

    const key = typeof event.event_key === 'string' ? event.event_key.trim() : '';
    switch (key) {
      case BOT_MENU_KEYS.LOOKUP_COLLEAGUE:
        return await this._openColleagueQuickPicker();
      case BOT_MENU_KEYS.CODE_QA:
        return await this._openQuickCodeQaPanel();
      case BOT_MENU_KEYS.CREATE_TASK:
        return await this._openQuickTaskPanel();
      case BOT_MENU_KEYS.IDE_HANDOFF:
        return await this._openQuickHandoffPanel();
      case BOT_MENU_KEYS.NEW_CHAT:
        return await this._handleSlashCommand('/new', { fromMenu: true });
      case BOT_MENU_KEYS.STATUS:
        return await this._handleSlashCommand('/status');
      case BOT_MENU_KEYS.REPOS:
        return await this._handleSlashCommand('/repos');
      case BOT_MENU_KEYS.AUTH:
        return await this._handleSlashCommand('/auth');
      case BOT_MENU_KEYS.HELP:
        return await this._handleSlashCommand('/help');
      default:
        this.logger.warn?.(`[Orchestrator] Unknown bot_menu event_key: ${key || '(empty)'}`);
        return null;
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

    if (chatType !== 'p2p') {
      // Passive group @Joey auto-triage is disabled; only private DM with owner is handled.
      return;
    }
    if (senderId !== this.config.ownerOpenId) {
      this.logger.warn?.(
        `[Orchestrator] Ignored unauthorized p2p message from ${senderId || 'unknown'}`
      );
      return;
    }

    const messageId = getMsgId(msg);
    if (!messageId) return;

    // 2. Deduplicate
    if (this.db.isMessageSeen(messageId)) {
      return;
    }
    this.db.markMessageSeen(messageId, chatId, senderId);

    // 3. Private DM Routing:
    //    - Quoted reply to an existing Case card binds to that Case (text or media/attachments).
    //    - Unquoted pure-media DM (image/file/media/merge_forward without meaningful text) gets a
    //      direct plain-Chinese guidance message without invoking the no-tool Direct Chat LLM.
    //    - Other unquoted DM messages go purely to Direct Chat (structured workflows launch from bottom menu).
    const quoteId = typeof msg.parent_id === 'string' ? msg.parent_id.trim() : '';
    const rootQuoteId = typeof msg.root_id === 'string' ? msg.root_id.trim() : '';
    const isPlainText = isPlainTextOrPostWithoutMedia(msg, rawText);

    if (quoteId || rootQuoteId) {
      const linkedCase =
        (quoteId && this.db.getCaseByInboxCardMsgId?.(quoteId)) ||
        (rootQuoteId && this.db.getCaseByInboxCardMsgId?.(rootQuoteId)) ||
        null;
      if (linkedCase) {
        await this._withMessageReaction(messageId, () =>
          this._handleQuotedCaseReply(msg, linkedCase, rawText, { hasMedia: !isPlainText })
        );
        return;
      }
    }

    if (isUnquotedPureMediaDm(msg, rawText, isPlainText)) {
      await this._sendPlainTextToOwner(PURE_MEDIA_DM_GUIDANCE);
      return;
    }

    const chatText = rawText || (!isPlainText ? `[${msgType}]` : '');
    if (!chatText) {
      return;
    }
    await this._handleDirectChat(msg, chatText);
  }

  async _handleDirectChat(msg, userText, { quotedText: explicitQuotedText } = {}) {
    const messageId = getMsgId(msg);
    const emojiType =
      typeof this.config?.directChat?.thinkingEmoji === 'string'
        ? this.config.directChat.thinkingEmoji.trim()
        : 'THINKING';

    if (messageId) {
      this._cacheChatMessage(messageId, userText);
    }

    let reactionId = '';
    if (emojiType && messageId && typeof this.larkCli?.addMessageReaction === 'function') {
      try {
        const r = await this.larkCli.addMessageReaction({ messageId, emojiType });
        if (r?.ok && r.reactionId) {
          reactionId = r.reactionId;
        }
      } catch (err) {
        this.logger.warn?.('[Orchestrator] addMessageReaction failed:', err?.message || err);
      }
    }

    try {
      const quotedText =
        explicitQuotedText !== undefined
          ? String(explicitQuotedText || '').trim()
          : msg?.parent_id
            ? await this._resolveQuotedMessageText(msg.parent_id)
            : '';

      const repos = Array.isArray(this.config.repos) ? this.config.repos : [];
      if (typeof this.agyRunner?.directChat !== 'function') {
        await this._sendPlainTextToOwner('直聊模式暂不可用，请检查服务配置或通过底部菜单使用结构化功能。');
        return null;
      }

      const res = await this.agyRunner.directChat(
        ({ isFirstTurn }) =>
          buildDirectChatPrompt({
            userText,
            repos,
            quotedText,
            isFirstTurn,
          }),
        { cancelKey: messageId ? `direct-chat:${messageId}` : undefined }
      );

      const rawReplyText =
        String(res?.reply || '').trim() || '抱歉，我刚才没组织好回答，可以再说一下吗？';
      const resetPrefix =
        res?.autoResetReason === 'idle_timeout'
          ? '（距上次对话已超过空闲时限，已自动开启新对话）\n'
          : res?.autoResetReason === 'max_turns'
            ? '（上一轮直聊已满轮数，已自动开启新对话）\n'
            : '';
      const replyText = `${resetPrefix}${rawReplyText}`;
      const sent = await this._sendPlainTextToOwner(
        replyText,
        messageId ? `chat-${messageId}` : undefined
      );
      if (sent?.messageId) {
        this._cacheChatMessage(sent.messageId, replyText);
      }

      return { reply: replyText, messageId: sent?.messageId || null, turns: res?.turns ?? 0 };
    } catch (err) {
      if (err?.isCancelled) {
        return null;
      }
      this.logger.error?.('[Orchestrator] Direct chat error:', err?.message || err);
      await this._sendPlainTextToOwner(formatUserError(err, { context: 'direct_chat' }));
      return null;
    } finally {
      if (reactionId && messageId && typeof this.larkCli?.deleteMessageReaction === 'function') {
        try {
          await this.larkCli.deleteMessageReaction({ messageId, reactionId });
        } catch (err) {
          this.logger.warn?.('[Orchestrator] deleteMessageReaction failed:', err?.message || err);
        }
      }
    }
  }

  async _openColleagueQuickPicker({ notice = '' } = {}) {
    let recentContacts = [];
    try {
      recentContacts = this.db.listRecentContacts?.(6) || [];
    } catch {
      recentContacts = [];
    }
    const card = buildColleagueQuickPickerCard({ recentContacts, notice });
    return await this._sendQuickPanelCard(QUICK_PANEL_TYPES.COLLEAGUE_PICKER, card);
  }

  _getLastSelectedRepoId() {
    try {
      return String(this.db?.getKv?.('last_selected_repo_id') || '').trim();
    } catch {
      return '';
    }
  }

  _setLastSelectedRepoId(repoId) {
    const clean = typeof repoId === 'string' ? repoId.trim() : '';
    if (!clean || clean === '__auto__') return;
    try {
      this.db?.setKv?.('last_selected_repo_id', clean);
    } catch {
      // Non-fatal persistence failure
    }
  }

  async _openQuickCodeQaPanel({ preselectedRepoId = '', prefilledQuestion = '', notice = '' } = {}) {
    const repos = this._reloadReposSafe();
    const effectivePreselect = preselectedRepoId || this._getLastSelectedRepoId();
    const card = buildQuickCodeQaCard({
      repos,
      preselectedRepoId: effectivePreselect,
      prefilledQuestion,
      notice,
    });
    const sent = await this._sendQuickPanelCard(QUICK_PANEL_TYPES.QUICK_CODE_QA, card);
    if (sent?.messageId && prefilledQuestion && prefilledQuestion.length > 900) {
      this._saveQuickCardDraft(sent.messageId, { question: prefilledQuestion });
    }
    return sent;
  }

  async _openQuickTaskPanel(msg = null) {
    const emptyDraft = { summary: '', description: '', due_iso: '' };
    const card = buildTaskPreviewCard({
      isQuickPanel: true,
      taskDraft: emptyDraft,
    });
    return await this._sendQuickPanelCard(QUICK_PANEL_TYPES.QUICK_TASK, card);
  }

  async _openQuickHandoffPanel({ preselectedRepoId = '', prefilledQuestion = '', notice = '' } = {}) {
    const repos = this._reloadReposSafe();
    const effectivePreselect = preselectedRepoId || this._getLastSelectedRepoId();
    const card = buildQuickHandoffCard({
      repos,
      preselectedRepoId: effectivePreselect,
      prefilledQuestion,
      notice,
    });
    const sent = await this._sendQuickPanelCard(QUICK_PANEL_TYPES.QUICK_HANDOFF, card);
    if (sent?.messageId && prefilledQuestion && prefilledQuestion.length > 900) {
      this._saveQuickCardDraft(sent.messageId, { question: prefilledQuestion });
    }
    return sent;
  }

  async _resolveBranchForDirectShortcut(repo, { branchHint = '', contextText = '' } = {}) {
    const adapter = getSourceAdapter(repo);
    if (!adapter.supportsBranches) {
      return { ok: true, branch: null };
    }
    let branches = [];
    try {
      branches = await this.gitManager.listRepoBranches(repo.path);
    } catch (err) {
      return {
        ok: false,
        branch: null,
        notice: `⚠️ 读取仓库 ${repo.label || repo.id} 分支失败：${formatUserError(err)}（请手动选择或重试）`,
      };
    }

    if (!Array.isArray(branches) || branches.length === 0) {
      return {
        ok: false,
        branch: null,
        notice: `⚠️ 未能在仓库 ${repo.label || repo.id} 中发现可用分支，请确认仓库状态后选择。`,
      };
    }

    const cleanHint = String(branchHint || '').trim();
    if (cleanHint) {
      let resolved = this.gitManager.resolveManualBranchInput(branches, cleanHint);
      if (resolved.status === 'not_found') {
        branches = await this.gitManager.listRepoBranches(repo.path, { bypassCache: true });
        resolved = this.gitManager.resolveManualBranchInput(branches, cleanHint);
      }
      if (resolved.status === 'exact' || resolved.status === 'unique') {
        return { ok: true, branch: resolved.branch };
      }
      if (resolved.status === 'ambiguous') {
        const customOptions = resolved.matches.map((b) => ({
          value: b.ref,
          text: formatBranchOptionLabel(b, { matchedHint: true }),
          branch: b,
        }));
        return {
          ok: false,
          branch: null,
          customBranchOptions: customOptions,
          notice: `⚠️ 分支关键词 \`${cleanHint}\` 命中 ${resolved.totalMatches} 个分支，请从下拉列表选择。`,
        };
      }
      return {
        ok: false,
        branch: null,
        branchInputDefault: cleanHint,
        notice: `⚠️ 未找到与 \`${cleanHint}\` 匹配的分支，请从下拉列表选择或重新输入。`,
      };
    }

    const ranked = this.gitManager.rankBranchCandidates(branches, {
      branchHints: [],
      contextText,
      limit: 8,
    });
    if (ranked?.autoSelectedRef) {
      const autoMatched = branches.find((b) => b.ref === ranked.autoSelectedRef);
      if (autoMatched) {
        return { ok: true, branch: autoMatched };
      }
    }
    if (ranked?.uniqueContextBranch) {
      return { ok: true, branch: ranked.uniqueContextBranch };
    }
    const checkedOut = branches.find((b) => b.isCheckedOut);
    return { ok: true, branch: checkedOut || branches[0] };
  }

  async _handleHashCodeQaDirect(
    msg,
    repo,
    question,
    { branchHint = '', cardMsgId = null, syncContext = null, preEnriched = null } = {}
  ) {
    const chatId = msg?.chat_id || '';
    const senderId = getSenderId(msg) || this.config.ownerOpenId;
    const messageId = getMsgId(msg) || '';
    const preDocs = Array.isArray(preEnriched?.docExcerpts) ? preEnriched.docExcerpts : [];
    const fetchedDocs = await this._fetchDocExcerptsForText(question);
    const docExcerpts = dedupeDocExcerpts(preDocs, fetchedDocs);
    const adapter = getSourceAdapter(repo);

    let caseData = this.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: chatId,
      source_msg_id: messageId,
      source_sender_open_id: senderId,
      source_app_link: preEnriched?.sourceAppLink || '',
      inbox_card_msg_id: cardMsgId || null,
      repo_id: repo.id,
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: question.slice(0, 120),
        recommended_repo_ids: [repo.id],
      },
      payload: {
        trigger: 'hash_qa',
        messages: msg ? [msg] : [],
        ownerNotes: '',
        recommendedRepoId: repo.id,
        selectedRepoId: repo.id,
        enriched: {
          combinedText: question,
          attachments: Array.isArray(preEnriched?.attachments) ? preEnriched.attachments : [],
          attachmentPreviews: Array.isArray(preEnriched?.attachmentPreviews)
            ? preEnriched.attachmentPreviews
            : [],
          docExcerpts,
          sourceAppLink: preEnriched?.sourceAppLink || '',
          rawMessages: Array.isArray(preEnriched?.rawMessages)
            ? preEnriched.rawMessages
            : msg
              ? [msg]
              : [],
          warnings: Array.isArray(preEnriched?.warnings) ? preEnriched.warnings : [],
        },
      },
    });
    const caseId = caseData.case_id;
    this.db.appendAudit(caseId, 'hash_code_qa_direct', { repoId: repo.id, branchHint });

    try {
      const branchRes = await this._resolveBranchForDirectShortcut(repo, {
        branchHint,
        contextText: question,
      });
      if (!branchRes.ok || (adapter.supportsBranches && !branchRes.branch)) {
        return await this._renderPlatformBranchApprovalCard(caseData, {
          selectedRepoId: repo.id,
          branchNotice: branchRes.notice || '⚠️ 请确认目标分支后开始排查。',
          customBranchOptions: branchRes.customBranchOptions || null,
          branchInputDefault: branchRes.branchInputDefault || '',
          autoSelectOverride: branchRes.customBranchOptions ? '' : undefined,
          syncContext,
        });
      }

      return await this._analyzeCaseRepo(
        caseData,
        repo.id,
        '',
        [CASE_STATES.PENDING_APPROVAL],
        { branch: branchRes.branch, syncContext }
      );
    } catch (err) {
      const latest = this.db.getCase(caseId) || caseData;
      if (err?.isCancelled || latest.state === CASE_STATES.IGNORED) {
        return latest;
      }
      this.logger.error?.(`[Orchestrator] Direct # Code QA ${caseId} failed:`, err?.message || err);
      this.db.updateCase(caseId, { state: CASE_STATES.ERROR });
      this.db.appendAudit(caseId, 'hash_code_qa_error', err?.message || String(err));
      const canOfferHandoff = this._canOfferHandoffForCase(latest, repo);
      await this._sendOrPatchCaseCard(
        latest,
        buildErrorCard({
          caseId,
          title: '快速查代码失败',
          errorMessage: formatUserError(err, { allowIdeHandoff: canOfferHandoff }),
          sourceLabel: formatCaseSourceLabel(latest, this.config.ownerOpenId),
          showHandoffButton: canOfferHandoff,
        }),
        { syncContext }
      );
      return this.db.getCase(caseId);
    }
  }

  async _handleHashCodeQaAuto(
    msg,
    question,
    { branchHint = '', cardMsgId = null, syncContext = null, preEnriched = null } = {}
  ) {
    const chatId = msg?.chat_id || '';
    const senderId = getSenderId(msg) || this.config.ownerOpenId;
    const messageId = getMsgId(msg) || '';
    const repos = this._reloadReposSafe();
    const preDocs = Array.isArray(preEnriched?.docExcerpts) ? preEnriched.docExcerpts : [];
    const fetchedDocs = await this._fetchDocExcerptsForText(question);
    const docExcerpts = dedupeDocExcerpts(preDocs, fetchedDocs);

    let caseData = this.db.createCase({
      state: CASE_STATES.ENRICHING,
      source_chat_id: chatId,
      source_msg_id: messageId,
      source_sender_open_id: senderId,
      source_app_link: preEnriched?.sourceAppLink || '',
      inbox_card_msg_id: cardMsgId || null,
      payload: {
        trigger: 'hash_qa',
        messages: msg ? [msg] : [],
        ownerNotes: '',
        branchHints: branchHint ? [branchHint] : [],
        enriched: {
          combinedText: question,
          attachments: Array.isArray(preEnriched?.attachments) ? preEnriched.attachments : [],
          attachmentPreviews: Array.isArray(preEnriched?.attachmentPreviews)
            ? preEnriched.attachmentPreviews
            : [],
          docExcerpts,
          sourceAppLink: preEnriched?.sourceAppLink || '',
          rawMessages: Array.isArray(preEnriched?.rawMessages)
            ? preEnriched.rawMessages
            : msg
              ? [msg]
              : [],
          warnings: Array.isArray(preEnriched?.warnings) ? preEnriched.warnings : [],
        },
      },
    });
    const caseId = caseData.case_id;
    this.db.appendAudit(caseId, 'hash_code_qa_auto_started');

    const sentCardId = await this._sendOrPatchCaseCard(
      caseData,
      buildProgressCard({
        title: '正在识别目标仓库',
        stageText: '⏳ 正在根据你的问题匹配最相关的仓库与分支...',
        caseId,
        sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
      }),
      { syncContext }
    );
    if (sentCardId && sentCardId !== caseData.inbox_card_msg_id) {
      caseData = this.db.updateCase(caseId, { inbox_card_msg_id: sentCardId });
    }

    let triage = null;
    try {
      const prompt = buildTriagePrompt({
        combinedText: question,
        attachments: [],
        attachmentPreviews: [],
        docExcerpts,
        repos,
        ownerNotes: branchHint ? `用户指定分支关键词：${branchHint}` : '',
      });
      const res = await this.agyRunner.triage(prompt, { cancelKey: caseId });
      triage = res?.structured ?? res;
    } catch (err) {
      if (err?.isCancelled || this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
        return this.db.getCase(caseId);
      }
      this.logger.warn?.('[Orchestrator] # auto-recommend triage fallback:', err?.message || err);
    }

    if (this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
      return this.db.getCase(caseId);
    }

    const repoById = new Map(repos.map((r) => [r.id, r]));
    const recIds = Array.isArray(triage?.recommended_repo_ids)
      ? triage.recommended_repo_ids.filter((id) => repoById.has(id))
      : [];
    const recommendedRepoId = recIds[0] || '';
    const branchHints = [
      ...(branchHint ? [branchHint] : []),
      ...(Array.isArray(triage?.branch_hints) ? triage.branch_hints : []),
    ];

    caseData = this.db.updateCase(caseId, {
      state: CASE_STATES.PENDING_APPROVAL,
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: triage?.summary || question.slice(0, 120),
        recommended_repo_ids: recIds,
        recommendation_reason: triage?.recommendation_reason || '',
        branch_hints: branchHints,
        confidence: triage?.confidence || 'MID',
      },
      payload: {
        ...(caseData.payload || {}),
        recommendedRepoId,
        selectedRepoId: recommendedRepoId,
        alternativeRepoIds: recIds.slice(1),
        recommendationReason: triage?.recommendation_reason || '',
        branchHints,
      },
    });

    return await this._renderPlatformBranchApprovalCard(caseData, {
      selectedRepoId: recommendedRepoId,
      branchInputDefault: branchHint,
    });
  }

  async _handleBangQuickTask(
    msg,
    text,
    { quotedText = '', cardMsgId = null, syncContext = null, preEnriched = null } = {}
  ) {
    const chatId = msg?.chat_id || '';
    const senderId = getSenderId(msg) || this.config.ownerOpenId;
    const messageId = getMsgId(msg) || '';

    let caseData = this.db.createCase({
      state: CASE_STATES.ENRICHING,
      source_chat_id: chatId,
      source_msg_id: messageId,
      source_sender_open_id: senderId,
      source_app_link: preEnriched?.sourceAppLink || '',
      inbox_card_msg_id: cardMsgId || null,
      payload: {
        trigger: 'bang_task',
        messages: msg ? [msg] : [],
        ownerNotes: '',
        enriched: {
          combinedText: quotedText ? `${text}\n\n引用背景：${quotedText}` : text,
          attachments: Array.isArray(preEnriched?.attachments) ? preEnriched.attachments : [],
          attachmentPreviews: Array.isArray(preEnriched?.attachmentPreviews)
            ? preEnriched.attachmentPreviews
            : [],
          docExcerpts: Array.isArray(preEnriched?.docExcerpts) ? preEnriched.docExcerpts : [],
          sourceAppLink: preEnriched?.sourceAppLink || '',
          rawMessages: Array.isArray(preEnriched?.rawMessages)
            ? preEnriched.rawMessages
            : msg
              ? [msg]
              : [],
          warnings: Array.isArray(preEnriched?.warnings) ? preEnriched.warnings : [],
        },
      },
    });
    const caseId = caseData.case_id;
    this.db.appendAudit(caseId, 'bang_quick_task_started');

    const cardMsgIdOut = await this._sendOrPatchCaseCard(
      caseData,
      buildProgressCard({
        title: '正在整理待办事项',
        stageText: '⏳ 正在提取任务标题、详情与截止日期...',
        caseId,
        sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
      }),
      { syncContext, toast: syncContext ? { type: 'info', content: '正在整理待办事项...' } : null }
    );
    if (cardMsgIdOut && cardMsgIdOut !== caseData.inbox_card_msg_id) {
      caseData = this.db.updateCase(caseId, { inbox_card_msg_id: cardMsgIdOut });
    }

    let taskDraft = {
      summary: text.slice(0, 80),
      description: quotedText ? `${text}\n\n引用背景：${quotedText}` : text,
      due_iso: '',
    };

    try {
      const prompt = buildQuickTaskPrompt({ text, quotedText });
      const res = await this.agyRunner.triage(prompt, { cancelKey: caseId });
      if (this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
        return this.db.getCase(caseId);
      }
      const parsed = res?.structured ?? res;
      if (parsed?.task_draft && typeof parsed.task_draft === 'object') {
        const extractedSummary = String(parsed.task_draft.summary || parsed.summary || '').trim();
        const extractedDesc = String(parsed.task_draft.description || '').trim();
        const extractedDue = String(parsed.task_draft.due_iso || '').trim();
        if (extractedSummary) {
          taskDraft = {
            summary: extractedSummary.slice(0, 80),
            description: extractedDesc || taskDraft.description,
            due_iso: extractedDue,
          };
        }
      }
    } catch (err) {
      if (err?.isCancelled || this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
        return this.db.getCase(caseId);
      }
      this.logger.warn?.('[Orchestrator] Quick task extraction fell back to raw text:', err?.message || err);
    }

    caseData = this.db.updateCase(caseId, {
      state: CASE_STATES.PENDING_TASK_CONFIRM,
      triage_json: {
        intent: INTENTS.READY_TASK,
        summary: taskDraft.summary,
        task_draft: taskDraft,
      },
    });
    this.db.appendAudit(caseId, 'bang_quick_task_ready', { summary: taskDraft.summary });

    await this._sendOrPatchCaseCard(
      caseData,
      buildTaskPreviewCard({
        caseId,
        taskDraft,
        sourceAppLink: caseData.source_app_link || '',
        sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
      })
    );
    return this.db.getCase(caseId);
  }

  async _handleTildeDirectHandoff(
    msg,
    repo,
    question,
    { branchHint = '', cardMsgId = null, syncContext = null, preEnriched = null } = {}
  ) {
    const adapter = getSourceAdapter(repo);
    if (!adapter.supportsIdeHandoff) {
      const noticeText = `仓库「${repo?.label || repo?.id || ''}」是知识库，暂不支持转交本机 IDE 代码深查；可直接发 \`#${repo?.id || ''} 问题\` 快速检索知识库。`;
      if (cardMsgId) {
        this.db.markMessageSeen?.(`panel_done:${cardMsgId}`, 'panel', this.config.ownerOpenId);
        const card = ensureCardWithinSizeLimit(
          buildCompletedCard({
            title: '知识库无需转交 IDE',
            detailMarkdown: noticeText,
            tagText: '提示',
            template: 'blue',
          })
        );
        if (!syncContext?.tryConsume(card, { type: 'info', content: '知识库请直接使用快速检索' })) {
          await this.larkCli.patchInteractiveCard({ messageId: cardMsgId, card });
        }
      } else {
        await this._sendPlainTextToOwner(noticeText);
      }
      return null;
    }

    const chatId = msg?.chat_id || '';
    const senderId = getSenderId(msg) || this.config.ownerOpenId;
    const messageId = getMsgId(msg) || '';
    const cleanBranchHint = String(branchHint || '').trim();
    const docExcerpts = dedupeDocExcerpts(
      Array.isArray(preEnriched?.docExcerpts) ? preEnriched.docExcerpts : [],
      await this._fetchDocExcerptsForText(question)
    );

    let caseData = this.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: chatId,
      source_msg_id: messageId,
      source_sender_open_id: senderId,
      source_app_link: preEnriched?.sourceAppLink || '',
      inbox_card_msg_id: cardMsgId || null,
      repo_id: repo.id,
      payload: {
        trigger: 'tilde_handoff',
        messages: msg ? [msg] : [],
        recommendedRepoId: repo.id,
        selectedRepoId: repo.id,
        branchHints: cleanBranchHint ? [cleanBranchHint] : [],
        problem_summary: question.slice(0, 120),
        demand_summary: question,
        combinedText: question,
        enriched: {
          combinedText: question,
          attachments: Array.isArray(preEnriched?.attachments) ? preEnriched.attachments : [],
          attachmentPreviews: Array.isArray(preEnriched?.attachmentPreviews)
            ? preEnriched.attachmentPreviews
            : [],
          docExcerpts,
          sourceAppLink: preEnriched?.sourceAppLink || '',
          rawMessages: Array.isArray(preEnriched?.rawMessages)
            ? preEnriched.rawMessages
            : msg
              ? [msg]
              : [],
          warnings: Array.isArray(preEnriched?.warnings) ? preEnriched.warnings : [],
        },
      },
    });
    const caseId = caseData.case_id;

    let targetBranch = null;
    try {
      const branchRes = await this._resolveBranchForDirectShortcut(repo, {
        branchHint: cleanBranchHint,
        contextText: question,
      });
      if (branchRes.ok && branchRes.branch) {
        targetBranch = branchRes.branch;
      } else if (cleanBranchHint) {
        return await this._renderPlatformBranchApprovalCard(caseData, {
          selectedRepoId: repo.id,
          branchNotice:
            branchRes.notice || `⚠️ 未能唯一匹配分支「${cleanBranchHint}」，请在下方确认分支后转交 IDE 深查。`,
          customBranchOptions: branchRes.customBranchOptions || null,
          branchInputDefault: branchRes.branchInputDefault || '',
          autoSelectOverride: branchRes.customBranchOptions ? '' : undefined,
          syncContext,
          toast: { type: 'warning', content: '请确认目标分支后再转交 IDE' },
        });
      }
    } catch {
      targetBranch = null;
    }

    const branchDisplay = targetBranch ? formatBranchDisplay(targetBranch) : '(默认工作区当前分支)';
    const selectedBranchSnapshot = targetBranch
      ? {
          ref: targetBranch.ref,
          shortName: targetBranch.shortName || '',
          refShort: targetBranch.refShort || '',
          shortSha: targetBranch.shortSha || '',
          fullSha: targetBranch.fullSha || '',
          source: targetBranch.source || '',
          hasDivergedPeer: Boolean(targetBranch.hasDivergedPeer),
          displayName: branchDisplay,
        }
      : null;
    const repoLabel = repo.label || repo.id;
    const projectSubdir = resolveRepoProjectSubdir(repo.path, repo.projectSubdir);

    try {
      let headSha = '';
      try {
        const headRes =
          typeof this.gitManager?.getHeadCommitSha === 'function'
            ? await this.gitManager.getHeadCommitSha(repo.path)
            : repo.path && fs.existsSync(repo.path)
              ? await getHeadCommitSha(repo.path)
              : { ok: false, commitSha: '' };
        if (headRes?.ok && headRes.commitSha) {
          headSha = String(headRes.commitSha).trim();
        }
      } catch {
        headSha = '';
      }
      const branchMismatchWarning = buildBranchMismatchWarning({
        headSha,
        targetBranch,
        repoLabel,
      });

      const prompt = buildDeepHandoffPrompt({
        caseData,
        repo,
        projectSubdir,
        branch: targetBranch,
        ownerNotes: cleanBranchHint ? `指定分支关键词：${cleanBranchHint}` : '',
        branchMismatchWarning,
      });

      const handoffOpts = {
        caseId,
        prompt,
        repo,
        projectSubdir,
        branch: targetBranch,
        writeClipboardFn: this.writeClipboard,
        conversationServiceUrl: this.config.ideHandoff?.conversationServiceUrl,
        csrfToken: this.config.ideHandoff?.csrfToken,
      };
      if (this.config.ideHandoff?.handoffDir) {
        handoffOpts.handoffDir = this.config.ideHandoff.handoffDir;
      }
      const handoffRes = await executeDeepHandoff(handoffOpts);

      caseData = this.db.updateCase(caseId, {
        state: CASE_STATES.COMPLETED,
        repo_id: repo.id,
        agy_conversation_id: handoffRes.conversationId || null,
        payload: {
          ...(caseData.payload || {}),
          ...(selectedBranchSnapshot
            ? {
                selectedBranchRef: selectedBranchSnapshot.ref,
                selectedBranch: selectedBranchSnapshot,
              }
            : {}),
          deepHandoff: handoffRes,
        },
      });
      this.db.appendAudit(caseId, 'tilde_deep_handoff_created', {
        repoId: repo.id,
        branchRef: targetBranch?.ref || '',
        mode: handoffRes.mode,
        filePath: handoffRes.filePath,
      });

      const resolvedProjectPath =
        projectSubdir === '.'
          ? path.resolve(repo.path)
          : path.resolve(repo.path, projectSubdir);
      const modeLabel =
        handoffRes.mode === 'conversation_service'
          ? `Antigravity 会话服务直连（Conversation ID: \`${handoffRes.conversationId || '-'}\`）`
          : '本地文件 + 剪贴板交接（`clipboard_file`）';
      const detailLines = [
        ...(branchMismatchWarning ? [branchMismatchWarning, ''] : []),
        `- **交接模式**：${modeLabel}`,
        `- **目标仓库 / 子目录**：\`${repoLabel}\`（\`${projectSubdir}\`）`,
        `- **目标分支**：\`${branchDisplay}${targetBranch?.shortSha ? ` @ ${targetBranch.shortSha}` : ''}\``,
        `- **交接文件路径**：\`${handoffRes.filePath}\``,
        `- **剪贴板状态**：${handoffRes.copiedToClipboard ? '✅ 已复制到剪贴板' : '⚠️ 未复制到剪贴板，请直接读取上方文件'}`,
        '',
        '**打开 Antigravity IDE 指引**：',
        handoffRes.mode === 'conversation_service'
          ? `已在 Antigravity IDE 创建深度排查会话，可使用 \`agy "${resolvedProjectPath}"\` 或在 IDE 中打开该工作区继续排查。`
          : `请使用 \`agy "${resolvedProjectPath}"\` 打开 Antigravity IDE，按 \`Ctrl+V\` 粘贴提示词（或直接打开 \`${handoffRes.filePath}\`）开始深度排查。`,
      ];

      await this._sendOrPatchCaseCard(
        caseData,
        buildCompletedCard({
          title: '🚀 已转交 Antigravity 深度排查',
          detailMarkdown: detailLines.join('\n'),
          sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
        }),
        {
          allowTerminal: true,
          syncContext,
          toast: { type: 'success', content: '已转交 IDE 深度排查' },
        }
      );
      return caseData;
    } catch (err) {
      this.logger.error?.(`[Orchestrator] Direct ~ Handoff ${caseId} failed:`, err?.message || err);
      const updated = this.db.updateCase(caseId, {
        state: CASE_STATES.ERROR,
        ...(selectedBranchSnapshot
          ? {
              payload: {
                ...(caseData.payload || {}),
                selectedBranchRef: selectedBranchSnapshot.ref,
                selectedBranch: selectedBranchSnapshot,
              },
            }
          : {}),
      });
      this.db.appendAudit(caseId, 'tilde_handoff_error', err?.message || String(err));
      const latest = updated || caseData;
      const canOfferHandoff = this._canOfferHandoffForCase(latest, repo);
      await this._sendOrPatchCaseCard(
        latest,
        buildErrorCard({
          caseId,
          title: 'IDE 深度排查交接失败',
          errorMessage: formatUserError(err, { allowIdeHandoff: canOfferHandoff }),
          sourceLabel: formatCaseSourceLabel(latest, this.config.ownerOpenId),
          showHandoffButton: canOfferHandoff,
        }),
        { syncContext }
      );
      return this.db.getCase(caseId);
    }
  }

  async _drainQueuedQuotedReplies(caseId) {
    const latest = this.db.getCase(caseId);
    if (!latest || IN_FLIGHT_CASE_STATES.has(latest.state) || TERMINAL_CASE_STATES.has(latest.state)) {
      return latest;
    }
    const queued = Array.isArray(latest.payload?.queuedQuotedReplies)
      ? latest.payload.queuedQuotedReplies
      : [];
    if (queued.length === 0) {
      return latest;
    }

    const combinedQueuedText = queued
      .map((item) => String(item?.rawText || '').trim())
      .filter(Boolean)
      .join('\n');
    const mediaMessages = queued
      .filter((item) => Boolean(item?.hasMedia) && item?.msg)
      .map((item) => item.msg);
    const firstItem = queued[0] || {};
    const anyMedia = mediaMessages.length > 0 || queued.some((item) => Boolean(item?.hasMedia));

    const clearedCase = this.db.updateCase(caseId, {
      payload: {
        ...(latest.payload || {}),
        queuedQuotedReplies: [],
      },
    });
    this.db.appendAudit(caseId, 'queued_quoted_reply_drained', {
      count: queued.length,
      mediaCount: mediaMessages.length,
    });

    return await this._handleQuotedCaseReply(
      mediaMessages[0] || firstItem.msg || { message_id: firstItem.messageId || '', content: combinedQueuedText },
      clearedCase,
      combinedQueuedText,
      { hasMedia: anyMedia, mediaMessages }
    );
  }

  async _handleQuotedCaseReply(
    msg,
    linkedCase,
    rawText,
    { hasMedia = false, mediaMessages = null } = {}
  ) {
    const caseId = linkedCase.case_id;
    const payload = linkedCase.payload || {};

    if (IN_FLIGHT_CASE_STATES.has(linkedCase.state)) {
      const existingQueue = Array.isArray(payload.queuedQuotedReplies)
        ? payload.queuedQuotedReplies
        : [];
      const nextQueue = [
        ...existingQueue.slice(-4),
        {
          rawText: String(rawText || ''),
          hasMedia: Boolean(hasMedia),
          messageId: getMsgId(msg) || '',
          msg: hasMedia ? msg : undefined,
          queuedAt: Date.now(),
        },
      ];
      const updated = this.db.updateCase(caseId, {
        payload: {
          ...payload,
          queuedQuotedReplies: nextQueue,
        },
      });
      this.db.appendAudit(caseId, 'quoted_reply_queued_in_flight', {
        state: linkedCase.state,
        queueLength: nextQueue.length,
      });
      await this._sendPlainTextToOwner('已暂存这条补充信息，当前处理完成后会在卡片中提供「一键带入」按钮。');
      return updated;
    }

    let mediaEnriched = null;
    if (hasMedia) {
      const batchToEnrich =
        Array.isArray(mediaMessages) && mediaMessages.length > 0
          ? mediaMessages
          : msg
            ? [msg]
            : [];
      if (batchToEnrich.length > 0) {
        try {
          mediaEnriched = await enrichIncomingBatch({
            batch: batchToEnrich,
            larkCli: this.larkCli,
            uatQueue: this.uatQueue,
            resourceDir: this.resourceDir,
            maxAttachmentBytes: this.config.lookup?.maxAttachmentBytes ?? 15728640,
          });
        } catch (err) {
          this.logger.warn?.(
            `[Orchestrator] Quoted media enrich failed for ${caseId}:`,
            err?.message || err
          );
        }
      }
    }

    const mediaText = String(mediaEnriched?.combinedText || '').trim();
    const trimmedRawText = String(rawText || '').trim();
    const effectiveText =
      (trimmedRawText && mediaText && !mediaText.includes(trimmedRawText)
        ? `${trimmedRawText}\n${mediaText}`
        : mediaText || trimmedRawText) ||
      (hasMedia ? `[${getMsgType(msg)}]` : '');
    const nextNotes = [payload.ownerNotes, effectiveText].filter(Boolean).join('\n');
    const extraDocs = !hasMedia && effectiveText ? await this._fetchDocExcerptsForText(effectiveText) : [];
    const hasEnrichedAdditions = Boolean(mediaEnriched || extraDocs.length > 0);
    const mergedEnriched = hasEnrichedAdditions
      ? mergeEnrichedPayloads(payload.enriched || {}, mediaEnriched, extraDocs)
      : payload.enriched;

    const failQuotedCase = async (targetCase, err, title = '引用回复处理失败') => {
      const targetId = targetCase.case_id;
      const latest = this.db.getCase(targetId) || targetCase;
      if (err?.isCancelled || latest.state === CASE_STATES.IGNORED) {
        return latest;
      }
      this.logger.error?.(
        `[Orchestrator] Quoted reply on case ${targetId} failed:`,
        err?.message || err
      );
      this.db.updateCase(targetId, { state: CASE_STATES.ERROR });
      this.db.appendAudit(targetId, 'quoted_reply_error', err?.message || String(err));
      const canOfferHandoff = this._canOfferHandoffForCase(latest);
      await this._sendOrPatchCaseCard(
        latest,
        buildErrorCard({
          caseId: targetId,
          title,
          errorMessage: formatUserError(err, { allowIdeHandoff: canOfferHandoff }),
          sourceAppLink: latest.source_app_link || '',
          sourceLabel: formatCaseSourceLabel(latest, this.config.ownerOpenId),
          showHandoffButton: canOfferHandoff,
        })
      );
      return this.db.getCase(targetId);
    };

    if (linkedCase.state === CASE_STATES.PENDING_CLARIFY || linkedCase.state === CASE_STATES.ERROR) {
      const { ok, caseData: updated } = this.db.transitionCase(
        caseId,
        [CASE_STATES.PENDING_CLARIFY, CASE_STATES.ERROR],
        {
          state: CASE_STATES.ENRICHING,
          payload: {
            ...payload,
            ownerNotes: nextNotes,
            ...(hasEnrichedAdditions ? { enriched: mergedEnriched } : {}),
          },
        }
      );
      if (!ok) return this.db.getCase(caseId);

      this.db.appendAudit(caseId, 'quoted_reply_rerun', {
        addedLength: effectiveText.length,
        hasMedia,
      });
      await this._sendOrPatchCaseCard(
        updated,
        buildProgressCard({
          title: '收到引用补充 · 正在重跑',
          stageText: '⏳ 已结合你引用回复的补充信息重新分析...',
          caseId,
          sourceLabel: formatCaseSourceLabel(updated, this.config.ownerOpenId),
        })
      );

      try {
        if (payload.trigger === 'lookup' && !payload.enriched && payload.lookupTarget) {
          return await this._runDemandWindowPipeline(updated, payload.lookupTarget, {
            extraMessagesCount: payload.extraMessagesCount || 0,
          });
        }
        if (payload.trigger === 'lookup' && !payload.lookupTarget && payload.lookupQuery) {
          return await this._resolveAndRunLookup(updated, payload.lookupQuery);
        }
        return await this._triageAndRoute(updated);
      } catch (err) {
        return await failQuotedCase(updated, err, '引用补充重跑失败');
      }
    }

    if (
      linkedCase.state === CASE_STATES.PENDING_APPROVAL ||
      linkedCase.state === CASE_STATES.PENDING_REPO_SELECT
    ) {
      const updated = this.db.updateCase(caseId, {
        payload: {
          ...payload,
          ownerNotes: nextNotes,
          ...(hasEnrichedAdditions ? { enriched: mergedEnriched } : {}),
        },
      });
      this.db.appendAudit(caseId, 'quoted_reply_note_added', {
        addedLength: effectiveText.length,
        hasMedia,
      });
      const preview = hasMedia && !rawText
        ? `已附带 ${mediaEnriched?.attachments?.length || 1} 份媒体附件`
        : effectiveText.slice(0, 120);
      return await this._renderPlatformBranchApprovalCard(updated, {
        branchNotice: `✅ 已通过引用回复追加分析提示：${preview}`,
      });
    }

    if (linkedCase.state === CASE_STATES.PENDING_TASK_CONFIRM) {
      const prevDraft = linkedCase.triage?.task_draft || {};
      const updatedDraft = {
        summary: prevDraft.summary || effectiveText.slice(0, 80),
        description: [prevDraft.description, effectiveText].filter(Boolean).join('\n\n'),
        due_iso: prevDraft.due_iso || '',
      };
      const updated = this.db.updateCase(caseId, {
        triage_json: {
          ...(linkedCase.triage || {}),
          task_draft: updatedDraft,
        },
        payload: {
          ...payload,
          ownerNotes: nextNotes,
          ...(hasEnrichedAdditions ? { enriched: mergedEnriched } : {}),
        },
      });
      this.db.appendAudit(caseId, 'quoted_reply_task_updated', {
        addedLength: effectiveText.length,
        hasMedia,
      });
      await this._sendOrPatchCaseCard(
        updated,
        buildTaskPreviewCard({
          caseId,
          taskDraft: updatedDraft,
          sourceAppLink: updated.source_app_link || '',
        })
      );
      return updated;
    }

    if (linkedCase.state === CASE_STATES.PENDING_REPLY_REVIEW) {
      const targetRepoId = linkedCase.repo_id || payload.selectedRepoId || '';
      const savedBranch = payload.selectedBranch;
      const targetRepoObj = targetRepoId
        ? this._reloadReposSafe().find((r) => r.id === targetRepoId) || null
        : null;
      const targetSupportsBranches = targetRepoObj
        ? Boolean(getSourceAdapter(targetRepoObj).supportsBranches)
        : true;
      const workingCase = hasEnrichedAdditions
        ? this.db.updateCase(caseId, {
            payload: {
              ...payload,
              enriched: mergedEnriched,
            },
          })
        : linkedCase;
      if (targetRepoId && (savedBranch?.ref || !targetSupportsBranches)) {
        this.db.appendAudit(caseId, 'quoted_reply_reanalyze', {
          addedLength: effectiveText.length,
          hasMedia,
        });
        try {
          return await this._analyzeCaseRepo(
            workingCase,
            targetRepoId,
            nextNotes,
            [CASE_STATES.PENDING_REPLY_REVIEW],
            { branch: targetSupportsBranches ? savedBranch : null }
          );
        } catch (err) {
          return await failQuotedCase(workingCase, err, '引用追问分析失败');
        }
      }
      const { ok, caseData: pending } = this.db.transitionCase(
        caseId,
        [CASE_STATES.PENDING_REPLY_REVIEW],
        {
          state: CASE_STATES.PENDING_APPROVAL,
          payload: {
            ...(workingCase.payload || payload),
            ownerNotes: nextNotes,
          },
        }
      );
      if (ok) {
        return await this._renderPlatformBranchApprovalCard(pending, {
          selectedRepoId: targetRepoId,
          branchNotice: `✅ 已追加追问：${effectiveText.slice(0, 120)}，请确认分支后重新分析。`,
        });
      }
      return this.db.getCase(caseId);
    }

    if (linkedCase.state === CASE_STATES.WAITING_MORE) {
      const { ok, caseData: updated } = this.db.transitionCase(
        caseId,
        [CASE_STATES.WAITING_MORE],
        {
          state: CASE_STATES.ENRICHING,
          payload: {
            ...payload,
            ownerNotes: nextNotes,
            ...(hasEnrichedAdditions ? { enriched: mergedEnriched } : {}),
          },
        }
      );
      if (!ok) return this.db.getCase(caseId);
      this.db.appendAudit(caseId, 'quoted_reply_waiting_resume', {
        addedLength: effectiveText.length,
        hasMedia,
      });
      await this._sendOrPatchCaseCard(
        updated,
        buildProgressCard({
          title: '收到引用补充 · 正在继续分析',
          stageText: '⏳ 已合并你的引用补充，正在继续分拣...',
          caseId,
          sourceLabel: formatCaseSourceLabel(updated, this.config.ownerOpenId),
        })
      );
      try {
        return await this._triageAndRoute(updated);
      } catch (err) {
        return await failQuotedCase(updated, err, '引用补充分析失败');
      }
    }

    // Terminal COMPLETED with repo (plus branch for code repos, or branchless for knowledge bases)
    // -> spawn linked follow-up Case without mutating terminal row
    const completedRepoId = linkedCase.repo_id || payload.selectedRepoId || '';
    const completedRepoObj = completedRepoId
      ? this._reloadReposSafe().find((r) => r.id === completedRepoId) || null
      : null;
    const completedSupportsBranches = completedRepoObj
      ? Boolean(getSourceAdapter(completedRepoObj).supportsBranches)
      : true;
    if (
      linkedCase.state === CASE_STATES.COMPLETED &&
      completedRepoId &&
      (payload.selectedBranch?.ref || !completedSupportsBranches)
    ) {
      const repoId = completedRepoId;
      const priorSummary = String(linkedCase.analysis?.internal_analysis || '').slice(0, 800);
      const followupNotes = [
        payload.ownerNotes,
        priorSummary ? `[上一轮分析结论摘要]\n${priorSummary}` : '',
        `[老板引用追问]\n${effectiveText}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const followupEnriched = hasEnrichedAdditions
        ? mergedEnriched
        : payload.enriched || { combinedText: effectiveText, attachments: [] };

      const followupCase = this.db.createCase({
        state: CASE_STATES.PENDING_APPROVAL,
        source_chat_id: msg.chat_id || linkedCase.source_chat_id || '',
        source_msg_id: getMsgId(msg),
        source_sender_open_id: getSenderId(msg) || this.config.ownerOpenId,
        source_app_link: linkedCase.source_app_link || '',
        repo_id: repoId,
        triage_json: linkedCase.triage || null,
        payload: {
          trigger: 'quoted_followup',
          parentCaseId: caseId,
          messages: [msg],
          enriched: followupEnriched,
          recommendedRepoId: repoId,
          selectedRepoId: repoId,
          selectedBranchRef: completedSupportsBranches ? payload.selectedBranch?.ref || '' : '',
          selectedBranch: completedSupportsBranches ? payload.selectedBranch || null : null,
          ownerNotes: followupNotes,
        },
      });
      this.db.appendAudit(followupCase.case_id, 'quoted_followup_created', {
        parentCaseId: caseId,
        repoId,
        hasMedia,
      });

      try {
        return await this._analyzeCaseRepo(
          followupCase,
          repoId,
          followupNotes,
          [CASE_STATES.PENDING_APPROVAL],
          { branch: completedSupportsBranches ? payload.selectedBranch : null }
        );
      } catch (err) {
        return await failQuotedCase(followupCase, err, '引用追问分析失败');
      }
    }

    // Other terminal cards (e.g. IGNORED or completed task) -> direct chat with quoted case summary
    const fallbackSummary = extractCaseSummaryForQuote(linkedCase);
    return await this._handleDirectChat(msg, effectiveText, {
      quotedText: String(fallbackSummary).slice(0, 1200),
    });
  }

  async _sendAuthStatusCard({ syncContext = null, messageId = '' } = {}) {
    const check = await this.checkAuthStatus({ alertOnFailure: false });
    const user = check.user || {};
    const bot = check.bot || {};
    const tokenStatusMap = {
      valid: '正常',
      needs_refresh: '正常（待自动续期）',
      expired: '已过期',
      invalid: '已失效',
    };
    const rawTokenStatus = user.tokenStatus || (check.ok ? 'valid' : 'invalid');
    const humanTokenStatus = tokenStatusMap[rawTokenStatus] || (check.ok ? '正常' : '需重新登录');
    const lines = [
      `- **机器人身份**：${bot.available && bot.verified !== false ? '✅ 正常' : '❌ 异常'}（${bot.appName || (bot.status === 'ready' ? '已就绪' : bot.status) || '未知'}）`,
      `- **个人飞书授权**：${check.ok ? '✅ 有效' : '⚠️ 需要重新授权'}`,
      `- **登录状态**：${humanTokenStatus}`,
    ];
    if (user.expiresAt) {
      lines.push(`- **访问令牌有效期至**：${user.expiresAt}`);
    }
    if (user.refreshExpiresAt) {
      lines.push(`- **刷新令牌有效期至**：${user.refreshExpiresAt}`);
    }
    if (!check.ok) {
      lines.push('\n请在本地终端运行：\n```powershell\nnpm.cmd run auth:login\n```');
    }
    const card = ensureCardWithinSizeLimit(
      buildInfoCard({
        title: check.ok ? '飞书授权状态正常' : '飞书授权需要重新登录',
        template: check.ok ? 'green' : 'red',
        tagText: '/auth',
        markdown: lines.join('\n'),
        elements: !check.ok
          ? [
              {
                tag: 'column_set',
                flex_mode: 'flow',
                horizontal_spacing: 'small',
                columns: [
                  {
                    tag: 'column',
                    width: 'auto',
                    elements: [
                      {
                        tag: 'button',
                        text: { tag: 'plain_text', content: '重新检查授权状态' },
                        type: 'primary_filled',
                        behaviors: [
                          { type: 'callback', value: { action: CARD_ACTIONS.RECHECK_AUTH } },
                        ],
                      },
                    ],
                  },
                ],
              },
            ]
          : [],
      })
    );
    const toast = {
      type: check.ok ? 'success' : 'warning',
      content: check.ok ? '飞书授权状态正常' : '个人飞书授权仍异常，请重新登录',
    };
    if (syncContext && syncContext.tryConsume(card, toast)) {
      if (check.ok) {
        this.db.setKv?.(AUTH_ALERT_CARD_KV_KEY, '');
      }
      return check;
    }
    const cleanMsgId = typeof messageId === 'string' ? messageId.trim() : '';
    if (cleanMsgId) {
      const patchRes = await this.larkCli.patchInteractiveCard({ messageId: cleanMsgId, card });
      if (patchRes?.ok) {
        if (check.ok) {
          this.db.setKv?.(AUTH_ALERT_CARD_KV_KEY, '');
        }
        return check;
      }
    }
    await this._sendCardToOwner(card);
    if (check.ok) {
      this.db.setKv?.(AUTH_ALERT_CARD_KV_KEY, '');
    }
    return check;
  }

  async _handleSlashCommand(cmd, { fromMenu = false } = {}) {
    if (cmd === '/new') {
      const chatStatus = this.agyRunner?.getDirectChatStatus?.() || null;
      const activeTurns = chatStatus ? Number(chatStatus.turns || 0) : null;
      if (chatStatus && !chatStatus.active && activeTurns === 0 && this._recentChatMessages.size === 0) {
        await this._sendPlainTextToOwner('当前本来就是全新对话，无需清空记忆。');
        return;
      }
      if (fromMenu && chatStatus && activeTurns > 0) {
        await this._sendQuickPanelCard(
          QUICK_PANEL_TYPES.CONFIRM_NEW_CHAT,
          buildNewChatConfirmCard({
            turns: activeTurns,
            maxTurns: chatStatus.maxTurns || 10,
          })
        );
        return;
      }
      this.agyRunner?.resetDirectChat?.();
      this._recentChatMessages.clear();
      const clearedNote =
        activeTurns && activeTurns > 0 ? `（已清空之前的 ${activeTurns} 轮直聊记忆）` : '，之前的直聊记忆已清空';
      await this._sendPlainTextToOwner(`已开启新对话${clearedNote}。`);
      return;
    }

    if (cmd === '/repos') {
      const repos = this._reloadReposSafe();
      const repoLines =
        repos.length > 0
          ? repos
              .map((r, i) => {
                const adapter = getSourceAdapter(r);
                const kindBadge = adapter.kind === SOURCE_KINDS.KNOWLEDGE ? ' [知识库]' : ' [代码仓库]';
                return `${i + 1}. **${r.label || r.id}**${kindBadge} (\`${r.id}\`)\n   - 路径：\`${r.path}\`${r.hint ? `\n   - 说明：${r.hint}` : ''}`;
              })
              .join('\n')
          : '暂未配置任何仓库，可运行 `npm.cmd run setup` 引导配置。';
      const card = buildInfoCard({
        title: `已加载仓库（${repos.length}）`,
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
      const chatStatus = this.agyRunner?.getDirectChatStatus?.() || null;
      const flagIntervalSec = Math.round((this.config.flagPoller?.intervalMs ?? 60000) / 1000);
      const lines = [
        `- **运行状态**：✅ 在线`,
        `- **已配置仓库**：${repos.length} 个`,
        ...(chatStatus
          ? [
              `- **直聊记忆**：${chatStatus.active ? `进行中（${chatStatus.turns}/${chatStatus.maxTurns} 轮）` : `空闲（0/${chatStatus.maxTurns} 轮）`}`,
            ]
          : []),
        `- **正在处理**：${inFlightCount} 项${flagQueueDepth > 0 ? ` · 收藏待汇总 ${flagQueueDepth} 项` : ''}`,
        `- **收藏监控**：${this.flagPoller ? `已开启（每 ${flagIntervalSec} 秒检查一次）` : '未开启'}`,
        `- **近期记录**：共 ${recentCases.length} 条，其中待处理 ${activeCount} 条`,
      ];
      if (recentCases.length > 0) {
        const preview = recentCases
          .slice(0, 5)
          .map(
            (c) =>
              `  - ${humanizeCaseState(c.state)}${c.repo_id ? ` · ${c.repo_id}` : ''}（${formatCaseSourceLabel(c, this.config.ownerOpenId)}）`
          )
          .join('\n');
        lines.push(`\n**最近动态**\n${preview}`);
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
      '**极简入口边界**',
      '- **输入框直接发消息**：任何未引用的消息（纯文本、`@`/`#`/`!`/`~`、转发、图片/文件）全部进入纯直聊模式，不触发自动分拣或误弹卡片',
      '- **底部菜单栏**：100% 的结构化工作流统一从飞书底部菜单栏发起',
      '  - `找同事`：查看最近同事/群聊记录并提取最新诉求',
      '  - `查代码`：手动选择目标仓库（自动记住上次所选仓库）直接快速查代码',
      '  - `记待办`：快速新建个人飞书任务',
      '  - `IDE深查`：生成交接文件并写入剪贴板，切回本机 Antigravity IDE 深查',
      '  - `新对话` / `运行状态` / `仓库列表` / `授权检查` / `使用帮助`',
      '- **卡片引用回复**：在 Joey 发出的任务/查代码/澄清卡片上点「回复」，可继续补充文字、截图或文件',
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
        sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
      });
      const cardMsgId = await this._sendOrPatchCaseCard(caseData, progressCard);
      if (cardMsgId && cardMsgId !== caseData.inbox_card_msg_id) {
        caseData = this.db.updateCase(caseId, { inbox_card_msg_id: cardMsgId });
      }

      return await this._resolveAndRunLookup(caseData, parsed);
    } catch (err) {
      const latest = this.db.getCase(caseId) || caseData;
      if (err?.isCancelled || latest.state === CASE_STATES.IGNORED) {
        return latest;
      }
      this.logger.error?.(`[Orchestrator] Lookup case ${caseId} failed:`, err?.message || err);
      this.db.updateCase(caseId, { state: CASE_STATES.ERROR });
      this.db.appendAudit(caseId, 'lookup_error', err?.message || String(err));
      await this._sendOrPatchCaseCard(
        latest,
        buildErrorCard({
          caseId,
          title: '查找会话处理失败',
          errorMessage: formatUserError(err, { allowIdeHandoff: false }),
          sourceAppLink: latest.source_app_link || '',
          sourceLabel: formatCaseSourceLabel(latest, this.config.ownerOpenId),
        })
      );
      return this.db.getCase(caseId);
    }
  }

  async _resolveAndRunLookup(caseData, parsed) {
    const caseId = caseData.case_id;
    let recentContacts = [];
    try {
      recentContacts = this.db.listRecentContacts?.(20) || [];
    } catch {
      recentContacts = [];
    }
    const res = await resolveLookupTarget({
      targetQuery: parsed?.targetQuery,
      explicitGroup: Boolean(parsed?.explicitGroup),
      larkCli: this.larkCli,
      uatQueue: this.uatQueue,
      recentContacts,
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
          errorMessage: formatUserError(res.error || errMsg, { allowIdeHandoff: false }),
          sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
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
          sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
          tagText: '无结果',
          template: 'orange',
        }),
        { allowTerminal: true }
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
          detailMarkdown: `已匹配到同事 **${label}**，但当前没有历史私聊会话，无法拉取聊天记录（如需查群请使用 \`@群:${parsed?.targetQuery || ''}\`）。`,
          sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
          tagText: '无结果',
          template: 'orange',
        }),
        { allowTerminal: true }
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
        fallbackFromNoP2p: Boolean(res.fallbackFromNoP2p),
      });
      const fallbackNotice = res.fallbackFromNoP2p
        ? `ℹ️ 同事 **${res.noP2pUser?.label || parsed?.targetQuery || ''}** 暂无历史私聊记录，已自动为你找到以下相关群聊：`
        : '';
      await this._sendOrPatchCaseCard(
        caseData,
        buildTargetPickerCard({
          caseId,
          query: parsed?.targetQuery || '',
          candidates,
          notice: fallbackNotice,
        })
      );
      return this.db.getCase(caseId);
    }

    return await this._runDemandWindowPipeline(caseData, res.target);
  }

  async _runDemandWindowPipeline(caseData, target, { extraMessagesCount = 0 } = {}) {
    const caseId = caseData.case_id;
    try {
      this.db.recordRecentContact?.(target);
    } catch {
      // Non-fatal recent contact recording
    }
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
          sourceLabel: formatCaseSourceLabel(updated, this.config.ownerOpenId),
          tagText: '无结果',
          template: 'orange',
        }),
        { allowTerminal: true }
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

      const formatted = formatTimelineForPrompt(activeSlice, this.config.ownerOpenId, {
        sourceOrder: 'desc',
      });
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

      const demandRes = await this.agyRunner.extractDemandWindow(prompt, { cancelKey: caseId });
      if (this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
        return this.db.getCase(caseId);
      }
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
      const effectiveTimeRange = demand.time_range_label || timeRangeLabel || '';
      const updated = this.db.updateCase(caseId, {
        state: CASE_STATES.IGNORED,
        source_app_link: sourceAppLink,
        payload: {
          ...payload,
          demand,
          timeRangeLabel: effectiveTimeRange,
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
          sourceLabel: formatCaseSourceLabel(updated, this.config.ownerOpenId),
          tagText: '无结果',
          template: 'orange',
        }),
        { allowTerminal: true }
      );
      return this.db.getCase(caseId);
    }

    const selectedMessages = selectWindowMessages(
      activeSlice,
      demand.start_message_id,
      demand.end_message_id,
      { sourceOrder: 'desc' }
    );
    const enriched = await materializeSelectedWindow({
      selectedMessages,
      target,
      larkCli: this.larkCli,
      uatQueue: this.uatQueue,
      resourceDir: this.resourceDir,
      maxAttachmentBytes,
    });
    if (this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
      return this.db.getCase(caseId);
    }

    const recIds = Array.isArray(demand.recommended_repo_ids) ? demand.recommended_repo_ids : [];
    const repoById = new Map(repos.map((r) => [r.id, r]));
    const recRepos = recIds.map((id) => repoById.get(id)).filter(Boolean);
    const recommendedRepo = recRepos[0] || null;
    const alternativeRepos = recRepos.slice(1);
    const branchHints = Array.isArray(demand.branch_hints) ? demand.branch_hints : [];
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

    const latestBeforeDemandSave = this.db.getCase(caseId);
    const baseDemandPayload = {
      ...payload,
      ...(latestBeforeDemandSave?.payload?.queuedQuotedReplies
        ? { queuedQuotedReplies: latestBeforeDemandSave.payload.queuedQuotedReplies }
        : {}),
    };

    caseData = this.db.updateCase(caseId, {
      source_app_link: sourceAppLink,
      triage_json: triageSnapshot,
      payload: {
        ...baseDemandPayload,
        enriched,
        demand,
        timeRangeLabel: effectiveTimeRange,
        lookupTarget: target,
        lookupTimeline: allTimeline,
        lookupPageToken: pageToken,
        lookupHasMore: hasMore,
        lookupFetchedPages: fetchedPages,
        extraMessagesCount,
        recommendedRepoId: recommendedRepo?.id || '',
        selectedRepoId: recommendedRepo?.id || '',
        alternativeRepoIds: alternativeRepos.map((r) => r.id),
        recommendationReason: demand.recommendation_reason || '',
        branchHints,
        lookupCanLoadMore: canLoadMore,
      },
    });
    this.db.appendAudit(caseId, 'demand_window_extracted', {
      decision: demand.decision,
      messageCount: selectedMessages.length,
      recommendedRepoId: recommendedRepo?.id || '',
    });

    const pendingFollowupsCount = Array.isArray(caseData.payload?.queuedQuotedReplies)
      ? caseData.payload.queuedQuotedReplies.length
      : 0;

    if (demand.decision === INTENTS.READY_TASK) {
      caseData = this.db.updateCase(caseId, { state: CASE_STATES.PENDING_TASK_CONFIRM });
      await this._sendOrPatchCaseCard(
        caseData,
        buildTaskPreviewCard({
          caseId,
          taskDraft: demand.task_draft || {},
          sourceAppLink,
          sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
          pendingFollowupsCount,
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
          sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
          pendingFollowupsCount,
        })
      );
      return this.db.getCase(caseId);
    }

    // READY_CODE_QA or NEED_MORE_HISTORY cap fallback -> PENDING_APPROVAL
    caseData = this.db.updateCase(caseId, { state: CASE_STATES.PENDING_APPROVAL });
    return await this._renderPlatformBranchApprovalCard(caseData, {
      selectedRepoId: recommendedRepo?.id || '',
    });
  }

  async _renderPlatformBranchApprovalCard(
    caseData,
    {
      selectedRepoId,
      branchNotice = '',
      customBranchOptions = null,
      branchInputDefault = '',
      autoSelectOverride = undefined,
      showAdvancedOptions = false,
      syncContext = null,
      toast = null,
    } = {}
  ) {
    const repos = this._reloadReposSafe();
    const payload = caseData.payload || {};
    const enriched = payload.enriched || {};
    const demand = payload.demand || {};
    const triage = caseData.triage || {};
    const repoById = new Map(repos.map((r) => [r.id, r]));

    const recommendedRepoId = payload.recommendedRepoId || '';
    const recommendedRepo = repoById.get(recommendedRepoId) || null;
    const altIds = Array.isArray(payload.alternativeRepoIds)
      ? payload.alternativeRepoIds
      : Array.isArray(demand.recommended_repo_ids)
        ? demand.recommended_repo_ids.slice(1)
        : Array.isArray(triage.recommended_repo_ids)
          ? triage.recommended_repo_ids.slice(1)
          : [];
    const alternativeRepos = altIds
      .map((id) => repoById.get(id))
      .filter((r) => r && r.id !== recommendedRepoId);

    const effectiveSelectedId =
      selectedRepoId !== undefined
        ? selectedRepoId
        : payload.selectedRepoId !== undefined
          ? payload.selectedRepoId
          : recommendedRepoId;
    const selectedRepo = effectiveSelectedId ? repoById.get(effectiveSelectedId) || null : null;

    const branchHints = Array.isArray(payload.branchHints) ? payload.branchHints : [];
    const contextText = enriched.combinedText || '';
    let branchOptions = [];
    let selectedBranchRef = '';
    let selectedBranchSnapshot = payload.selectedBranch || null;
    let effectiveNotice = branchNotice || '';

    const selectedAdapter = selectedRepo ? getSourceAdapter(selectedRepo) : null;
    if (selectedRepo && selectedAdapter?.supportsBranches) {
      try {
        const branches = await this.gitManager.listRepoBranches(selectedRepo.path);
        const checkedOutCount = Array.isArray(branches)
          ? branches.filter((b) => b.isCheckedOut).length
          : 0;
        const defaultLimit = Math.min(20, Math.max(6, checkedOutCount + 3));
        const ranked = this.gitManager.rankBranchCandidates(branches, {
          branchHints,
          contextText,
          limit: defaultLimit,
        });
        branchOptions = Array.isArray(customBranchOptions)
          ? [...customBranchOptions]
          : [...ranked.options];
        const rawSavedRef =
          !Array.isArray(customBranchOptions) &&
          payload.selectedRepoId === selectedRepo.id &&
          typeof payload.selectedBranchRef === 'string'
            ? payload.selectedBranchRef.trim()
            : '';
        const preservedRef =
          rawSavedRef &&
          (branchOptions.some((o) => o.value === rawSavedRef) ||
            (Array.isArray(branches) && branches.some((b) => b.ref === rawSavedRef)))
            ? rawSavedRef
            : '';
        const fallbackDefaultRef =
          ranked.defaultSelectedRef || ranked.autoSelectedRef || '';
        selectedBranchRef =
          autoSelectOverride !== undefined
            ? autoSelectOverride
            : Array.isArray(customBranchOptions)
              ? ''
              : preservedRef || fallbackDefaultRef;

        if (selectedBranchRef) {
          const matched = (Array.isArray(branches) ? branches : []).find(
            (b) => b.ref === selectedBranchRef
          );
          if (matched) {
            if (!branchOptions.some((o) => o.value === matched.ref)) {
              branchOptions = [
                {
                  value: matched.ref,
                  text: formatBranchOptionLabel(matched, { matchedHint: true }),
                  branch: matched,
                },
                ...branchOptions,
              ].slice(0, 20);
            }
            selectedBranchSnapshot = {
              ref: matched.ref,
              shortName: matched.shortName || '',
              refShort: matched.refShort || '',
              shortSha: matched.shortSha || '',
              fullSha: matched.fullSha || '',
              source: matched.source || '',
              hasDivergedPeer: Boolean(matched.hasDivergedPeer),
              displayName: formatBranchDisplay(matched),
            };
          }
        } else {
          selectedBranchSnapshot = null;
        }
      } catch (err) {
        const warnMsg = `⚠️ 读取仓库 ${selectedRepo.label || selectedRepo.id} 分支失败：${formatUserError(
          err
        )}（可在下方切换其他仓库或手动重试）`;
        effectiveNotice = effectiveNotice ? `${effectiveNotice}\n${warnMsg}` : warnMsg;
      }
    }

    const freshBeforeApproval = this.db.getCase(caseData.case_id);
    if (freshBeforeApproval?.state === CASE_STATES.IGNORED) {
      return freshBeforeApproval;
    }
    const mergedPayloadForApproval = {
      ...payload,
      ...(freshBeforeApproval?.payload?.queuedQuotedReplies
        ? { queuedQuotedReplies: freshBeforeApproval.payload.queuedQuotedReplies }
        : {}),
      selectedRepoId: selectedRepo?.id || '',
      selectedBranchRef,
      selectedBranch: selectedBranchSnapshot,
    };

    caseData = this.db.updateCase(caseData.case_id, {
      payload: mergedPayloadForApproval,
    });

    const isLookup = payload.trigger === 'lookup';
    const targetLabel = isLookup ? payload.lookupTarget?.label || payload.lookupTarget?.chatId || '' : '';
    const targetKind = isLookup ? payload.lookupTarget?.kind || 'p2p' : '';
    const problemSummary =
      demand.problem_summary || triage.summary || enriched.combinedText?.slice(0, 300) || '';
    const demandSummary = demand.demand_summary || triage.summary || '';
    const recommendationReason =
      demand.recommendation_reason || triage.recommendation_reason || payload.recommendationReason || '';
    const attachmentsSummary = formatAttachmentsSummary(enriched);
    const sourceAppLink = caseData.source_app_link || enriched.sourceAppLink || '';
    const canLoadMore = isLookup && Boolean(payload.lookupCanLoadMore) && Boolean(payload.lookupTarget);
    const pendingFollowupsCount = Array.isArray(mergedPayloadForApproval.queuedQuotedReplies)
      ? mergedPayloadForApproval.queuedQuotedReplies.length
      : 0;

    await this._sendOrPatchCaseCard(
      caseData,
      buildDemandApprovalCard({
        caseId: caseData.case_id,
        targetLabel,
        targetKind,
        timeRangeLabel: payload.timeRangeLabel || demand.time_range_label || '',
        messageCount: Array.isArray(enriched.rawMessages)
          ? enriched.rawMessages.length
          : (payload.messages?.length ?? 0),
        problemSummary,
        demandSummary,
        sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
        attachmentsSummary,
        warnings: enriched.warnings || [],
        recommendedRepo,
        selectedRepo,
        alternativeRepos,
        recommendationReason,
        allRepos: repos,
        branchOptions,
        selectedBranchRef,
        branchNotice: effectiveNotice,
        branchInputDefault,
        ownerNotes: payload.ownerNotes || '',
        showAdvancedOptions,
        sourceAppLink,
        canLoadMore,
        pendingFollowupsCount,
      }),
      { syncContext, toast }
    );

    if (typeof this.gitManager?.prewarmRepoBranches === 'function') {
      const otherRepos = repos.filter(
        (r) => r.id !== selectedRepo?.id && getSourceAdapter(r).supportsBranches
      );
      if (otherRepos.length > 0) {
        void Promise.resolve(this.gitManager.prewarmRepoBranches(otherRepos)).catch(() => {});
      }
    }

    return this.db.getCase(caseData.case_id);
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
    const isPassiveIngress = trigger === 'flag' || firstMsg.chat_type === 'group';

    try {
      // Quiet passive ingress: for group @Joey and Flag entries without an existing card,
      // stay completely silent during enrichment & triage so IGNORE produces zero interruptions.
      if (!isPassiveIngress || caseData.inbox_card_msg_id) {
        const progressCard = buildProgressCard({
          title: '正在处理新消息',
          stageText: '⏳ 正在整理消息上下文、附件与关联飞书文档...',
          caseId,
          sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
        });

        const cardMsgId = await this._sendOrPatchCaseCard(caseData, progressCard);
        if (cardMsgId && cardMsgId !== caseData.inbox_card_msg_id) {
          caseData = this.db.updateCase(caseId, { inbox_card_msg_id: cardMsgId });
        }
      }

      const enriched = await enrichIncomingBatch({
        batch: combinedMessages,
        larkCli: this.larkCli,
        uatQueue: this.uatQueue,
        resourceDir: this.resourceDir,
        maxAttachmentBytes: this.config.lookup?.maxAttachmentBytes ?? 15728640,
      });

      if (this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
        return this.db.getCase(caseId);
      }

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
      const latest = this.db.getCase(caseId) || caseData;
      if (err?.isCancelled || latest.state === CASE_STATES.IGNORED) {
        return latest;
      }
      this.logger.error?.(`[Orchestrator] Case ${caseId} flush failed:`, err?.message || err);
      this.db.updateCase(caseId, { state: CASE_STATES.ERROR });
      this.db.appendAudit(caseId, 'error', err?.message || String(err));
      const canOfferHandoff = this._canOfferHandoffForCase(latest);
      await this._sendOrPatchCaseCard(
        latest,
        buildErrorCard({
          caseId,
          title: '消息处理失败',
          errorMessage: formatUserError(err, { allowIdeHandoff: canOfferHandoff }),
          sourceAppLink: latest.source_app_link || '',
          sourceLabel: formatCaseSourceLabel(latest, this.config.ownerOpenId),
          showHandoffButton: canOfferHandoff,
        })
      );
      return this.db.getCase(caseId);
    } finally {
      await this._clearPendingReactionsForMessages(combinedMessages);
    }
  }

  async _triageAndRoute(caseData) {
    const caseId = caseData.case_id;
    const payload = caseData.payload || {};
    const enriched = payload.enriched || {};
    const sourceAppLink = caseData.source_app_link || enriched.sourceAppLink || '';

    if (this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
      return this.db.getCase(caseId);
    }
    caseData = this.db.updateCase(caseId, { state: CASE_STATES.TRIAGING });
    const repos = this._reloadReposSafe();

    const triagePrompt = buildTriagePrompt({
      combinedText: enriched.combinedText || '',
      attachments: enriched.attachments || [],
      attachmentPreviews: enriched.attachmentPreviews || [],
      docExcerpts: enriched.docExcerpts || [],
      repos,
      ownerNotes: payload.ownerNotes || '',
    });

    const triageResult = await this.agyRunner.triage(triagePrompt, { cancelKey: caseId });
    if (this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
      return this.db.getCase(caseId);
    }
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
        const waitingCard = buildWaitingMoreCard({
          caseId,
          summary: triage.summary || '',
          sourceAppLink,
          sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
        });
        await this._sendOrPatchCaseCard(caseData, waitingCard);
        break;
      }

      case INTENTS.IGNORE: {
        caseData = this.db.updateCase(caseId, { state: CASE_STATES.IGNORED });
        const isPassiveSilent =
          !caseData.inbox_card_msg_id &&
          (payload.trigger === 'flag' || payload.messages?.[0]?.chat_type === 'group');
        if (isPassiveSilent) {
          this.db.appendAudit(caseId, 'passive_triage_ignored_silently', {
            summary: triage.summary || '',
          });
          break;
        }
        await this._sendOrPatchCaseCard(
          caseData,
          buildCompletedCard({
            title: '已自动忽略',
            detailMarkdown: triage.summary || '识别为闲聊或简单确认消息，无需处理。',
            sourceAppLink,
            sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
            tagText: '已忽略',
            template: 'grey',
          }),
          { allowTerminal: true }
        );
        break;
      }

      case INTENTS.NEED_CLARIFICATION: {
        caseData = this.db.updateCase(caseId, { state: CASE_STATES.PENDING_CLARIFY });
        const pendingFollowupsCount = Array.isArray(caseData.payload?.queuedQuotedReplies)
          ? caseData.payload.queuedQuotedReplies.length
          : 0;
        await this._sendOrPatchCaseCard(
          caseData,
          buildClarifyCard({
            caseId,
            summary: triage.summary,
            missingInfo: triage.missing_info,
            suggestedFollowup: triage.suggested_followup_reply,
            sourceAppLink,
            sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
            pendingFollowupsCount,
          })
        );
        break;
      }

      case INTENTS.READY_TASK: {
        caseData = this.db.updateCase(caseId, { state: CASE_STATES.PENDING_TASK_CONFIRM });
        const pendingFollowupsCount = Array.isArray(caseData.payload?.queuedQuotedReplies)
          ? caseData.payload.queuedQuotedReplies.length
          : 0;
        await this._sendOrPatchCaseCard(
          caseData,
          buildTaskPreviewCard({
            caseId,
            taskDraft: triage.task_draft,
            sourceAppLink,
            sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
            pendingFollowupsCount,
          })
        );
        break;
      }

      case INTENTS.READY_CODE_QA: {
        const repoById = new Map(repos.map((r) => [r.id, r]));
        const recIds = Array.isArray(triage.recommended_repo_ids)
          ? triage.recommended_repo_ids.filter((id) => repoById.has(id))
          : [];
        const recommendedRepoId = recIds[0] || payload.recommendedRepoId || '';
        const branchHints = Array.isArray(triage.branch_hints) ? triage.branch_hints : [];

        const latestPayload = this.db.getCase(caseId)?.payload || payload;
        caseData = this.db.updateCase(caseId, {
          state: CASE_STATES.PENDING_APPROVAL,
          payload: {
            ...payload,
            ...latestPayload,
            recommendedRepoId,
            selectedRepoId: recommendedRepoId,
            alternativeRepoIds: recIds.slice(1),
            recommendationReason: triage.recommendation_reason || '',
            branchHints,
          },
        });
        await this._renderPlatformBranchApprovalCard(caseData, {
          selectedRepoId: recommendedRepoId,
        });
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

  async _resolveApprovalRepoAndBranch(
    caseData,
    { actionValue = {}, formValues = {}, syncContext = null } = {}
  ) {
    const caseId = caseData.case_id;
    const payload = caseData.payload || {};
    const rawFormBranchSelect = String(formValues.branch_select ?? '').trim();
    const branchSelect =
      rawFormBranchSelect ||
      (formValues.branch_select === undefined
        ? String(payload.selectedBranchRef ?? '').trim()
        : '');
    const branchInput = String(formValues.branch_input ?? '').trim();
    const guidance = String(formValues.extra_guidance ?? '').trim();
    const nextNotes = [payload.ownerNotes, guidance].filter(Boolean).join('\n');

    let workingCase = caseData;
    if (guidance || workingCase.state !== CASE_STATES.PENDING_APPROVAL) {
      workingCase = this.db.updateCase(caseId, {
        state: CASE_STATES.PENDING_APPROVAL,
        payload: {
          ...payload,
          ...(guidance ? { ownerNotes: nextNotes } : {}),
        },
      });
    }

    const targetRepoId =
      payload.selectedRepoId ||
      payload.recommendedRepoId ||
      actionValue.repoId ||
      caseData.repo_id ||
      (Array.isArray(caseData.triage?.recommended_repo_ids)
        ? caseData.triage.recommended_repo_ids[0]
        : '') ||
      '';
    const repos = this._reloadReposSafe();
    const repo = repos.find((r) => r.id === targetRepoId);

    if (!repo) {
      await this._renderPlatformBranchApprovalCard(workingCase, {
        selectedRepoId: '',
        branchNotice: '⚠️ 请先点击上方目标仓库后再开始分析。',
        syncContext,
        toast: { type: 'warning', content: '请先选择目标仓库' },
      });
      return { ok: false, workingCase };
    }

    const adapter = getSourceAdapter(repo);
    if (!adapter.supportsBranches) {
      return {
        ok: true,
        workingCase,
        repo,
        targetBranch: null,
        nextNotes,
        guidance,
      };
    }

    let branches = await this.gitManager.listRepoBranches(repo.path);
    let targetBranch = null;

    if (branchInput) {
      let resolved = this.gitManager.resolveManualBranchInput(branches, branchInput);
      if (resolved.status === 'not_found') {
        branches = await this.gitManager.listRepoBranches(repo.path, { bypassCache: true });
        resolved = this.gitManager.resolveManualBranchInput(branches, branchInput);
      }
      if (resolved.status === 'exact' || resolved.status === 'unique') {
        targetBranch = resolved.branch;
      } else if (resolved.status === 'ambiguous') {
        const customOptions = resolved.matches.map((b) => ({
          value: b.ref,
          text: formatBranchOptionLabel(b, { matchedHint: true }),
          branch: b,
        }));
        await this._renderPlatformBranchApprovalCard(workingCase, {
          selectedRepoId: repo.id,
          customBranchOptions: customOptions,
          autoSelectOverride: '',
          branchInputDefault: '',
          branchNotice: `⚠️ 关键词 \`${branchInput}\` 命中 ${resolved.totalMatches} 个分支，请从下方缩小后的下拉列表中选择（或继续输入更精确的分支名）。`,
          syncContext,
          toast: {
            type: 'warning',
            content: `命中 ${resolved.totalMatches} 个分支，请从下拉列表选择`,
          },
        });
        return { ok: false, workingCase };
      } else {
        const branchNotice =
          resolved.status === 'invalid'
            ? `⚠️ 分支输入格式不合法（${resolved.reason}），请重新输入。`
            : `⚠️ 本地及缓存的 \`origin/*\` 中未找到与 \`${branchInput}\` 匹配的分支（未执行网络 fetch），请核对名称或从下拉列表选择。`;
        await this._renderPlatformBranchApprovalCard(workingCase, {
          selectedRepoId: repo.id,
          autoSelectOverride: '',
          branchInputDefault: branchInput,
          branchNotice,
          syncContext,
          toast: {
            type: 'warning',
            content:
              resolved.status === 'invalid'
                ? '分支名称格式不合法'
                : '未找到匹配分支，请核对后重试',
          },
        });
        return { ok: false, workingCase };
      }
    } else if (branchSelect) {
      const findBranchBySelect = (list) =>
        list.find(
          (b) =>
            b.ref === branchSelect ||
            b.refShort === branchSelect ||
            b.shortName === branchSelect
        );
      let matched = findBranchBySelect(branches);
      if (!matched) {
        branches = await this.gitManager.listRepoBranches(repo.path, { bypassCache: true });
        matched = findBranchBySelect(branches);
      }
      if (!matched) {
        await this._renderPlatformBranchApprovalCard(workingCase, {
          selectedRepoId: repo.id,
          autoSelectOverride: '',
          branchNotice: '⚠️ 所选分支已不在当前仓库中，请重新选择。',
          syncContext,
          toast: { type: 'warning', content: '所选分支不存在，请重新选择' },
        });
        return { ok: false, workingCase };
      }
      targetBranch = matched;
    } else {
      await this._renderPlatformBranchApprovalCard(workingCase, {
        selectedRepoId: repo.id,
        autoSelectOverride: '',
        branchNotice: '⚠️ 请先从下拉框选择目标分支，或在输入框填写分支名/关键词后再开始分析。',
        syncContext,
        toast: { type: 'warning', content: '请先选择或输入目标分支' },
      });
      return { ok: false, workingCase };
    }

    return {
      ok: true,
      workingCase,
      repo,
      targetBranch,
      nextNotes,
      guidance,
    };
  }

  async _analyzeCaseRepo(
    caseData,
    targetRepoId,
    nextOwnerNotes,
    allowedFromStates,
    { branch = null, syncContext = null } = {}
  ) {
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
          sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
        }),
        { syncContext }
      );
      return this.db.getCase(caseId);
    }

    const adapter = getSourceAdapter(repo);
    const supportsBranches = Boolean(adapter.supportsBranches);
    const effectiveNotes =
      nextOwnerNotes !== undefined ? nextOwnerNotes : payload.ownerNotes || '';

    if (supportsBranches && !branch?.ref) {
      const { ok, caseData: pending } = this.db.transitionCase(caseId, allowedFromStates, {
        state: CASE_STATES.PENDING_APPROVAL,
        repo_id: repo.id,
        payload: {
          ...payload,
          selectedRepoId: repo.id,
          ...(nextOwnerNotes !== undefined ? { ownerNotes: effectiveNotes } : {}),
        },
      });
      if (!ok) {
        this.logger.info?.(
          `[Orchestrator] Ignored missing-branch transition for case ${caseId} from state ${caseData.state}`
        );
        return this.db.getCase(caseId);
      }
      return await this._renderPlatformBranchApprovalCard(pending, {
        selectedRepoId: repo.id,
        branchNotice: '⚠️ 尚未指定目标分支，请先选择或输入分支。',
        syncContext,
      });
    }

    const branchDisplay = supportsBranches ? formatBranchDisplay(branch) : '知识库文档';
    const selectedBranchSnapshot = supportsBranches && branch
      ? {
          ref: branch.ref,
          shortName: branch.shortName || '',
          refShort: branch.refShort || '',
          shortSha: branch.shortSha || '',
          fullSha: branch.fullSha || '',
          source: branch.source || '',
          hasDivergedPeer: Boolean(branch.hasDivergedPeer),
          displayName: branchDisplay,
        }
      : null;

    const transitionPatch = {
      state: CASE_STATES.ANALYZING_CODE,
      repo_id: repo.id,
      payload: {
        ...payload,
        selectedRepoId: repo.id,
        selectedBranchRef: supportsBranches && branch ? branch.ref : '',
        selectedBranch: selectedBranchSnapshot,
        ...(nextOwnerNotes !== undefined ? { ownerNotes: effectiveNotes } : {}),
      },
    };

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

    let headSha = '';
    if (supportsBranches) {
      try {
        const headRes =
          typeof this.gitManager?.getHeadCommitSha === 'function'
            ? await this.gitManager.getHeadCommitSha(repo.path)
            : repo.path && fs.existsSync(repo.path)
              ? await getHeadCommitSha(repo.path)
              : { ok: false, commitSha: '' };
        if (headRes?.ok && /^[0-9a-f]{40}$/i.test(String(headRes.commitSha || '').trim())) {
          headSha = String(headRes.commitSha).trim().toLowerCase();
        }
      } catch {
        headSha = '';
      }
    }

    const branchFullSha =
      supportsBranches &&
      typeof branch?.fullSha === 'string' &&
      /^[0-9a-f]{40}$/i.test(branch.fullSha.trim())
        ? branch.fullSha.trim().toLowerCase()
        : '';
    const branchShortSha =
      supportsBranches &&
      typeof branch?.shortSha === 'string' &&
      /^[0-9a-f]{4,}$/i.test(branch.shortSha.trim())
        ? branch.shortSha.trim().toLowerCase()
        : '';
    let sameBranch = false;
    if (supportsBranches && headSha) {
      if (branchFullSha) {
        sameBranch = headSha === branchFullSha;
      } else if (branchShortSha) {
        sameBranch = headSha.startsWith(branchShortSha);
      }
    }

    if (this.db.getCase(caseId)?.state !== CASE_STATES.ANALYZING_CODE) {
      return this.db.getCase(caseId);
    }

    const repoLabel = repo.label || repo.id;
    const canCancelRerun = Boolean(current.payload?.previousAnalysis);
    const initialStageText = !supportsBranches
      ? `⏳ 正在知识库 **${repoLabel}** 中检索相关文档与表格...`
      : sameBranch
        ? `⏳ 正在仓库 **${repoLabel}**（当前工作区 \`${branchDisplay}\`）快速排查代码...`
        : `⏳ 正在仓库 **${repoLabel}**（分支 \`${branchDisplay}\`）创建只读快照并排查代码...`;

    await this._sendOrPatchCaseCard(
      current,
      buildProgressCard({
        title: supportsBranches ? '正在分析代码' : '正在检索知识库',
        stageText: initialStageText,
        caseId,
        sourceLabel: formatCaseSourceLabel(current, this.config.ownerOpenId),
        canCancelRerun,
      }),
      {
        syncContext,
        toast: { type: 'info', content: supportsBranches ? '已开始排查代码' : '已开始检索知识库' },
      }
    );

    const rawFocusHint = String(payload.lookupQuery?.focusHint || '').trim();
    const trimmedNotes = String(effectiveNotes || '').trim();
    const safeFocusHint =
      rawFocusHint &&
      (trimmedNotes === rawFocusHint || trimmedNotes.startsWith(`${rawFocusHint}\n`))
        ? ''
        : rawFocusHint;

    const attachmentsList = Array.isArray(enriched.attachments) ? enriched.attachments : [];
    const hasLocalAttachments =
      Boolean(this.resourceDir) &&
      attachmentsList.some((a) => {
        const p = typeof a === 'string' ? a : a?.local_path || a?.localPath || a?.path || '';
        return typeof p === 'string' && p.trim() !== '';
      });
    const extraAddDirs = hasLocalAttachments ? [this.resourceDir] : [];

    let lastProgressPatchAt = -Infinity;
    let lastProgressCategory = '';
    let progressPatchInFlight = false;
    let progressPatchPromise = Promise.resolve();
    const minProgressIntervalMs =
      typeof this.config?.codeQa?.progressMinIntervalMs === 'number' &&
      this.config.codeQa.progressMinIntervalMs >= 0
        ? this.config.codeQa.progressMinIntervalMs
        : PROGRESS_MIN_PATCH_INTERVAL_MS;

    const onProgress = ({ stage, toolName, target, stepCount = 0, elapsedMs = 0 } = {}) => {
      if (progressPatchInFlight) {
        return;
      }
      const now = Date.now();
      const { category, label: stepLabel } = formatToolStageChinese(toolName, stage, target, {
        isKnowledge: !supportsBranches,
      });
      if (Number.isFinite(lastProgressPatchAt) && now - lastProgressPatchAt < minProgressIntervalMs) {
        return;
      }
      if (
        Number.isFinite(lastProgressPatchAt) &&
        category === lastProgressCategory &&
        now - lastProgressPatchAt < PROGRESS_SAME_STAGE_INTERVAL_MS
      ) {
        return;
      }
      const latest = this.db.getCase(caseId);
      if (!latest || latest.state !== CASE_STATES.ANALYZING_CODE) {
        return;
      }

      const elapsedSec = Math.max(0, Math.round((Number(elapsedMs) || 0) / 1000));
      const steps = Number.isFinite(Number(stepCount)) ? Number(stepCount) : 0;
      const stageText = `⏳ [${repoLabel} · ${branchDisplay}] ${stepLabel}（第 ${steps} 步 · 已耗时 ${elapsedSec}s）`;

      lastProgressPatchAt = now;
      lastProgressCategory = category;
      progressPatchInFlight = true;
      progressPatchPromise = this._sendOrPatchCaseCard(
        latest,
        buildProgressCard({
          title: supportsBranches ? '正在快速排查代码' : '正在检索知识库',
          stageText,
          caseId,
          sourceLabel: formatCaseSourceLabel(latest, this.config.ownerOpenId),
          canCancelRerun,
        })
      )
        .catch(() => {})
        .finally(() => {
          progressPatchInFlight = false;
        });
    };

    let snapshot = null;
    try {
      let analyzeTargetDir = '';
      let effectiveShortSha = '';
      let commitSha = '';
      let repoIndex = '';
      let projectPath = '';

      const combinedQueryText = [
        caseData.triage?.problem_summary,
        caseData.triage?.summary,
        payload.demand?.problem_summary,
        payload.demand?.demand_summary,
        enriched.combinedText,
        effectiveNotes,
        safeFocusHint,
      ]
        .filter(Boolean)
        .join('\n');

      if (!supportsBranches) {
        analyzeTargetDir = path.resolve(repo.path);
        projectPath = analyzeTargetDir;
        effectiveShortSha = '';
        commitSha = '';
        repoIndex = await Promise.resolve(
          adapter.buildIndex({
            rootPath: analyzeTargetDir,
            worktreePath: analyzeTargetDir,
            queryText: combinedQueryText,
          })
        ).catch(() => '');
      } else if (sameBranch) {
        const projectSubdir = resolveRepoProjectSubdir(repo.path, repo.projectSubdir);
        projectPath =
          projectSubdir === '.'
            ? path.resolve(repo.path)
            : path.resolve(repo.path, projectSubdir);
        analyzeTargetDir = projectPath;
        effectiveShortSha = branch.shortSha || headSha.slice(0, 7);
        commitSha = branchFullSha || headSha;
        repoIndex = '';
      } else {
        snapshot = await this.gitManager.createDetachedWorktree({
          repoPath: repo.path,
          repoId: repo.id,
          caseId,
          branchRef: branch.ref,
        });
        analyzeTargetDir = snapshot.worktreePath;
        effectiveShortSha = snapshot.shortSha || branch.shortSha || '';
        commitSha = snapshot.commitSha || '';
        repoIndex = await Promise.resolve(
          adapter.buildIndex({
            worktreePath: snapshot.worktreePath,
            queryText: combinedQueryText,
          })
        ).catch(() => '');
      }

      if (this.db.getCase(caseId)?.state !== CASE_STATES.ANALYZING_CODE) {
        await progressPatchPromise;
        return this.db.getCase(caseId);
      }

      const prompt = adapter.buildQaPrompt({
        combinedText: enriched.combinedText || '',
        attachments: enriched.attachments || [],
        attachmentPreviews: enriched.attachmentPreviews || [],
        docExcerpts: enriched.docExcerpts || [],
        repo: { ...repo, path: analyzeTargetDir },
        branch: supportsBranches && branch
          ? {
              displayName: branchDisplay,
              ref: branch.ref,
              shortSha: effectiveShortSha,
            }
          : null,
        ownerNotes: effectiveNotes,
        focusHint: safeFocusHint,
        repoIndex,
        sameBranchMcp: supportsBranches && sameBranch,
        projectPath,
        deepHandoffHint: Boolean(adapter.supportsIdeHandoff),
      });

      const analysisRes = await this.agyRunner.analyzeCode({
        repoPath: analyzeTargetDir,
        extraAddDirs,
        prompt,
        conversationId: undefined,
        sameBranchMcp: supportsBranches && sameBranch,
        cancelKey: caseId,
        onProgress,
      });

      await progressPatchPromise;

      const latestAfterAnalyze = this.db.getCase(caseId);
      if (!latestAfterAnalyze || latestAfterAnalyze.state !== CASE_STATES.ANALYZING_CODE) {
        return latestAfterAnalyze;
      }

      const analysis = analysisRes?.structured ?? analysisRes;
      const nextConversationId = analysisRes?.conversationId ?? null;
      const mergedPostPayload = {
        ...(current.payload || {}),
        ...(latestAfterAnalyze.payload?.queuedQuotedReplies
          ? { queuedQuotedReplies: latestAfterAnalyze.payload.queuedQuotedReplies }
          : {}),
        previousAnalysis: null,
        previousRepoId: null,
        previousBranch: null,
        lastAnalyzedCommitSha: commitSha,
        lastAnalyzedSameBranch: supportsBranches && sameBranch,
      };

      const { ok: savedOk, caseData: updated } = this.db.transitionCase(
        caseId,
        [CASE_STATES.ANALYZING_CODE],
        {
          state: CASE_STATES.PENDING_REPLY_REVIEW,
          repo_id: repo.id,
          agy_conversation_id: nextConversationId,
          analysis_json: analysis,
          payload: mergedPostPayload,
        }
      );
      if (!savedOk) {
        return this.db.getCase(caseId);
      }

      this.db.appendAudit(caseId, 'code_qa_completed', {
        repoId: repo.id,
        sourceKind: adapter.kind,
        branchRef: supportsBranches && branch ? branch.ref : '',
        commitSha,
        sameBranch: supportsBranches && sameBranch,
      });

      const pendingFollowupsCount = Array.isArray(updated.payload?.queuedQuotedReplies)
        ? updated.payload.queuedQuotedReplies.length
        : 0;

      await this._sendOrPatchCaseCard(
        updated,
        buildReplyReviewCard({
          caseId,
          repoLabel,
          branchLabel: supportsBranches ? branchDisplay : '',
          commitSha: effectiveShortSha,
          internalAnalysis: String(analysis?.internal_analysis || ''),
          evidenceFiles: analysis?.evidence_files || [],
          externalReplyDraft: analysis?.external_reply_draft || '',
          sourceAppLink,
          sourceLabel: formatCaseSourceLabel(updated, this.config.ownerOpenId),
          confidence: analysis?.confidence || '',
          checkedMacros: Array.isArray(analysis?.checked_macros) ? analysis.checked_macros : [],
          needsMoreInfo: Boolean(analysis?.needs_more_info),
          followupQuestions: Array.isArray(analysis?.followup_questions)
            ? analysis.followup_questions
            : [],
          showHandoffButton: Boolean(adapter.supportsIdeHandoff),
          pendingFollowupsCount,
        })
      );

      return updated;
    } catch (err) {
      await progressPatchPromise;
      const latestOnError = this.db.getCase(caseId);
      if (err?.isCancelled || !latestOnError || latestOnError.state !== CASE_STATES.ANALYZING_CODE) {
        return latestOnError;
      }
      throw err;
    } finally {
      await progressPatchPromise;
      if (snapshot?.worktreePath) {
        await this.gitManager
          .removeDetachedWorktree({
            repoPath: repo.path,
            worktreePath: snapshot.worktreePath,
          })
          .catch((cleanErr) => {
            this.logger.warn?.(
              `[Orchestrator] Failed to remove detached worktree "${snapshot.worktreePath}":`,
              cleanErr?.message || cleanErr
            );
          });
      }
    }
  }

  handleCardAction(event) {
    return this._trackTask(this._handleCardActionInternal(event));
  }

  async handleCardActionSync(event) {
    const syncContext = createSyncCardContext(2000);
    this._trackTask(
      this._handleCardActionInternal(event, { syncContext })
        .catch((err) => {
          this.logger.error?.('[Orchestrator] handleCardActionSync error:', err?.message || err);
        })
        .finally(() => {
          syncContext.finishEmpty();
        })
    );
    return await syncContext.promise;
  }

  async _handleCardActionInternal(event, { syncContext = null, _fromQueue = false } = {}) {
    if (!event || typeof event !== 'object') return null;

    // Strict Authorization Gate: only ownerOpenId may interact with cards
    if (event.operator_id !== this.config.ownerOpenId) {
      this.logger.warn?.(
        `[Orchestrator] Ignored unauthorized card_action from operator ${event.operator_id || 'unknown'}`
      );
      syncContext?.tryConsume(null, { type: 'warning', content: '无权操作该卡片' });
      return null;
    }

    const actionValue = parseJsonSafe(event.action_value) || {};
    const formValues = parseJsonSafe(event.form_value) || {};
    const action = actionValue.action || event.action_name || '';
    if (!action) {
      const formKeys =
        formValues && typeof formValues === 'object' && !Array.isArray(formValues)
          ? Object.keys(formValues)
          : [];
      this.logger.warn?.('[Orchestrator] Ignored card_action without action identifier:', {
        action_tag: event.action_tag || '',
        action_name: event.action_name || '',
        message_id: event.message_id || '',
        form_keys: formKeys,
      });
      syncContext?.tryConsume(null, { type: 'warning', content: '未能识别卡片操作，请重试' });
      return null;
    }

    // Standalone auth alert card may not be bound to a case
    if (action === CARD_ACTIONS.RECHECK_AUTH) {
      return await this._sendAuthStatusCard({ syncContext, messageId: event.message_id || '' });
    }

    if (action === CARD_ACTIONS.CONFIRM_NEW_CHAT) {
      const quickCardId = typeof event.message_id === 'string' ? event.message_id.trim() : '';
      if (
        await this._rejectIfStaleQuickPanel(
          QUICK_PANEL_TYPES.CONFIRM_NEW_CHAT,
          quickCardId,
          syncContext
        )
      ) {
        return null;
      }
      const doneKey = quickCardId ? `panel_done:${quickCardId}` : '';
      if (doneKey && this.db.isMessageSeen?.(doneKey)) {
        syncContext?.tryConsume(null, { type: 'info', content: '该卡片已处理完成' });
        return null;
      }
      if (doneKey) {
        this.db.markMessageSeen?.(doneKey, 'panel', this.config.ownerOpenId);
      }
      this.agyRunner?.resetDirectChat?.();
      this._recentChatMessages.clear();
      const doneCard = ensureCardWithinSizeLimit(
        buildCompletedCard({
          title: '已开启新对话',
          detailMarkdown: '之前的直聊记忆已清空，直接发送文字即可开始全新对话。',
          tagText: '已清空',
          template: 'green',
        })
      );
      const toast = { type: 'success', content: '已开启新对话' };
      if (!syncContext?.tryConsume(doneCard, toast)) {
        if (event.message_id) {
          await this.larkCli.patchInteractiveCard({ messageId: event.message_id, card: doneCard });
        } else {
          await this._sendCardToOwner(doneCard);
        }
      }
      return null;
    }

    if (action === CARD_ACTIONS.CANCEL_NEW_CHAT) {
      const quickCardId = typeof event.message_id === 'string' ? event.message_id.trim() : '';
      if (
        await this._rejectIfStaleQuickPanel(
          QUICK_PANEL_TYPES.CONFIRM_NEW_CHAT,
          quickCardId,
          syncContext
        )
      ) {
        return null;
      }
      const doneKey = quickCardId ? `panel_done:${quickCardId}` : '';
      if (doneKey && this.db.isMessageSeen?.(doneKey)) {
        syncContext?.tryConsume(null, { type: 'info', content: '该卡片已处理完成' });
        return null;
      }
      if (doneKey) {
        this.db.markMessageSeen?.(doneKey, 'panel', this.config.ownerOpenId);
      }
      const keepCard = ensureCardWithinSizeLimit(
        buildCompletedCard({
          title: '已保留当前直聊记忆',
          detailMarkdown: '未清空对话记忆，可以继续当前话题。',
          tagText: '已取消',
          template: 'grey',
        })
      );
      const toast = { type: 'info', content: '已保留当前直聊记忆' };
      if (!syncContext?.tryConsume(keepCard, toast)) {
        if (event.message_id) {
          await this.larkCli.patchInteractiveCard({ messageId: event.message_id, card: keepCard });
        } else {
          await this._sendCardToOwner(keepCard);
        }
      }
      return null;
    }

    if (action === CARD_ACTIONS.UPGRADE_DIRECT_CHAT) {
      const upgradeKind = actionValue.upgradeKind === 'task' ? 'task' : 'code_qa';
      const question = String(actionValue.question || '').trim();
      const repoId = String(actionValue.repoId || '').trim();
      const quickCardId = typeof event.message_id === 'string' ? event.message_id.trim() : '';
      if (quickCardId) {
        const existingQuickCase = this.db.getCaseByInboxCardMsgId?.(quickCardId);
        if (existingQuickCase || this._activeQuickCardIds.has(quickCardId)) {
          syncContext?.tryConsume(null, { type: 'info', content: '正在处理中，请稍候' });
          return existingQuickCase || null;
        }
        this._activeQuickCardIds.add(quickCardId);
      }
      try {
        const syntheticMsg = {
          message_id: event.event_id || quickCardId || '',
          chat_id: event.chat_id || '',
          chat_type: 'p2p',
          sender_id: this.config.ownerOpenId,
          content: question,
        };
        if (!question) {
          syncContext?.tryConsume(null, { type: 'warning', content: '升级内容为空，请直接发指令' });
          return null;
        }
        if (upgradeKind === 'task') {
          return await this._handleBangQuickTask(syntheticMsg, question, {
            cardMsgId: quickCardId || null,
            syncContext,
          });
        }
        const repos = this._reloadReposSafe();
        const matchedRepo = repoId ? repos.find((r) => r.id === repoId) : null;
        if (matchedRepo) {
          return await this._handleHashCodeQaDirect(syntheticMsg, matchedRepo, question, {
            cardMsgId: quickCardId || null,
            syncContext,
          });
        }
        return await this._handleHashCodeQaAuto(syntheticMsg, question, {
          cardMsgId: quickCardId || null,
          syncContext,
        });
      } finally {
        if (quickCardId) {
          this._activeQuickCardIds.delete(quickCardId);
        }
      }
    }

    // Standalone quick-action panels (@, #, ~, !) are not bound to a pre-existing case
    const STANDALONE_QUICK_ACTIONS = new Set([
      CARD_ACTIONS.QUICK_PICK_RECENT_CONTACT,
      CARD_ACTIONS.SUBMIT_QUICK_LOOKUP,
      CARD_ACTIONS.SUBMIT_QUICK_CODE_QA,
      CARD_ACTIONS.SUBMIT_QUICK_HANDOFF,
      CARD_ACTIONS.SUBMIT_QUICK_TASK,
    ]);
    if (STANDALONE_QUICK_ACTIONS.has(action)) {
      const quickCardId = typeof event.message_id === 'string' ? event.message_id.trim() : '';
      const panelType = ACTION_TO_QUICK_PANEL_TYPE[action] || '';
      if (quickCardId) {
        const existingQuickCase = this.db.getCaseByInboxCardMsgId?.(quickCardId);
        if (existingQuickCase || this._activeQuickCardIds.has(quickCardId)) {
          this.logger.info?.(
            `[Orchestrator] Ignored duplicate quick-panel action ${action} on card ${quickCardId}`
          );
          syncContext?.tryConsume(null, { type: 'info', content: '正在处理中，请稍候' });
          return existingQuickCase || null;
        }
        if (panelType && (await this._rejectIfStaleQuickPanel(panelType, quickCardId, syncContext))) {
          return null;
        }
        this._activeQuickCardIds.add(quickCardId);
      }

      try {
        if (action === CARD_ACTIONS.QUICK_PICK_RECENT_CONTACT) {
          const target = {
            kind: actionValue.kind === 'group' ? 'group' : 'p2p',
            chatId: typeof actionValue.chatId === 'string' ? actionValue.chatId.trim() : '',
            userId: typeof actionValue.userId === 'string' ? actionValue.userId.trim() : '',
            label: typeof actionValue.label === 'string' ? actionValue.label.trim() : '',
            department:
              typeof actionValue.department === 'string' ? actionValue.department.trim() : '',
          };
          if (!target.chatId && !target.userId) {
            syncContext?.tryConsume(null, {
              type: 'warning',
              content: '快捷联系人信息无效，请重新搜索',
            });
            return null;
          }

          const caseData = this.db.createCase({
            state: CASE_STATES.ENRICHING,
            source_chat_id: event.chat_id || '',
            source_msg_id: event.event_id || event.message_id || '',
            source_sender_open_id: this.config.ownerOpenId,
            source_app_link: '',
            inbox_card_msg_id: quickCardId || null,
            payload: {
              trigger: 'lookup',
              lookupTarget: target,
              lookupQuery: {
                isLookup: true,
                targetQuery: target.label || target.chatId || target.userId,
                focusHint: '',
                explicitGroup: target.kind === 'group',
              },
              ownerNotes: '',
              messages: [],
            },
          });
          this.db.appendAudit(caseData.case_id, 'quick_pick_recent_contact', {
            label: target.label,
            kind: target.kind,
          });

          if (target.kind === 'p2p' && !target.chatId) {
            const closed = this.db.updateCase(caseData.case_id, { state: CASE_STATES.IGNORED });
            await this._sendOrPatchCaseCard(
              closed,
              buildCompletedCard({
                title: '暂无私聊会话记录',
                detailMarkdown: `已选择同事 **${target.label || target.userId}**，但当前没有历史私聊会话，无法拉取聊天记录。`,
                sourceLabel: formatCaseSourceLabel(closed, this.config.ownerOpenId),
              }),
              { allowTerminal: true, syncContext }
            );
            return closed;
          }

          await this._sendOrPatchCaseCard(
            caseData,
            buildProgressCard({
              title: '正在拉取聊天记录',
              stageText: `⏳ 正在拉取「${target.label || target.chatId}」近期消息与诉求...`,
              caseId: caseData.case_id,
              sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
            }),
            { syncContext, toast: { type: 'info', content: `正在拉取 ${target.label || '对象'}...` } }
          );
          try {
            return await this._runDemandWindowPipeline(caseData, target);
          } catch (err) {
            const latest = this.db.getCase(caseData.case_id) || caseData;
            if (err?.isCancelled || latest.state === CASE_STATES.IGNORED) return latest;
            this.db.updateCase(caseData.case_id, { state: CASE_STATES.ERROR });
            await this._sendOrPatchCaseCard(
              latest,
              buildErrorCard({
                caseId: caseData.case_id,
                title: '查找会话处理失败',
                errorMessage: formatUserError(err, { allowIdeHandoff: false }),
                sourceLabel: formatCaseSourceLabel(latest, this.config.ownerOpenId),
              })
            );
            return this.db.getCase(caseData.case_id);
          }
        }

        if (action === CARD_ACTIONS.SUBMIT_QUICK_LOOKUP) {
          const rawQuery = String(formValues.lookup_query ?? '').trim();
          const parsed = parseLookupBody(rawQuery);
          if (!parsed.isLookup) {
            const recentContacts = this.db.listRecentContacts?.(6) || [];
            const card = ensureCardWithinSizeLimit(
              buildColleagueQuickPickerCard({
                recentContacts,
                notice: '⚠️ 请输入有效的同事姓名或群名称（查群可加前缀 `群:`）。',
              })
            );
            if (!syncContext?.tryConsume(card, { type: 'warning', content: '请输入同事姓名或群名称' })) {
              if (quickCardId) {
                await this.larkCli.patchInteractiveCard({ messageId: quickCardId, card });
              } else {
                await this._sendCardToOwner(card);
              }
            }
            return null;
          }

          const caseData = this.db.createCase({
            state: CASE_STATES.ENRICHING,
            source_chat_id: event.chat_id || '',
            source_msg_id: event.event_id || event.message_id || '',
            source_sender_open_id: this.config.ownerOpenId,
            source_app_link: '',
            inbox_card_msg_id: quickCardId || null,
            payload: {
              trigger: 'lookup',
              lookupQuery: parsed,
              ownerNotes: '',
              messages: [],
            },
          });
          this.db.appendAudit(caseData.case_id, 'quick_lookup_submitted', {
            targetQuery: parsed.targetQuery,
            explicitGroup: parsed.explicitGroup,
          });

          await this._sendOrPatchCaseCard(
            caseData,
            buildProgressCard({
              title: '正在查找会话对象',
              stageText: `⏳ 正在搜索「${parsed.targetQuery}」的近期会话...`,
              caseId: caseData.case_id,
              sourceLabel: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
            }),
            { syncContext, toast: { type: 'info', content: `正在搜索 ${parsed.targetQuery}...` } }
          );
          try {
            return await this._resolveAndRunLookup(caseData, parsed);
          } catch (err) {
            const latest = this.db.getCase(caseData.case_id) || caseData;
            if (err?.isCancelled || latest.state === CASE_STATES.IGNORED) return latest;
            this.db.updateCase(caseData.case_id, { state: CASE_STATES.ERROR });
            await this._sendOrPatchCaseCard(
              latest,
              buildErrorCard({
                caseId: caseData.case_id,
                title: '查找会话处理失败',
                errorMessage: formatUserError(err, { allowIdeHandoff: false }),
                sourceLabel: formatCaseSourceLabel(latest, this.config.ownerOpenId),
              })
            );
            return this.db.getCase(caseData.case_id);
          }
        }

        if (action === CARD_ACTIONS.SUBMIT_QUICK_CODE_QA) {
          const repos = this._reloadReposSafe();
          const repoId = String(formValues.repo_id ?? '').trim();
          const branchHint = String(formValues.branch_hint ?? '').trim();
          const rawQuestion = String(formValues.question ?? '').trim();
          const savedDraft = quickCardId ? this._quickCardDrafts.get(quickCardId) : null;
          const question =
            savedDraft?.question && rawQuestion
              ? `${savedDraft.question}\n\n补充说明：${rawQuestion}`
              : rawQuestion || savedDraft?.question || '';

          if (!question) {
            const card = ensureCardWithinSizeLimit(
              buildQuickCodeQaCard({
                repos,
                preselectedRepoId: repoId,
                prefilledBranchHint: branchHint,
                notice: '⚠️ 请填写你想查询的代码问题或故障现象。',
              })
            );
            if (!syncContext?.tryConsume(card, { type: 'warning', content: '请先填写问题描述' })) {
              if (quickCardId) {
                await this.larkCli.patchInteractiveCard({ messageId: quickCardId, card });
              } else {
                await this._sendCardToOwner(card);
              }
            }
            return null;
          }
          if (quickCardId) {
            this._quickCardDrafts.delete(quickCardId);
          }

          const syntheticMsg = {
            message_id: event.event_id || event.message_id || `quick_qa_${Date.now()}`,
            chat_id: event.chat_id || '',
            chat_type: 'p2p',
            sender_id: this.config.ownerOpenId,
            sender_type: 'user',
            message_type: 'text',
            content: question,
          };
          const matchedRepo = repos.find((r) => r.id === repoId);
          if (!matchedRepo) {
            const card = ensureCardWithinSizeLimit(
              buildQuickCodeQaCard({
                repos,
                preselectedRepoId: this._getLastSelectedRepoId(),
                prefilledQuestion: question,
                prefilledBranchHint: branchHint,
                notice: '⚠️ 请选择有效的目标仓库。',
              })
            );
            if (!syncContext?.tryConsume(card, { type: 'warning', content: '请先选择目标仓库' })) {
              if (quickCardId) {
                await this.larkCli.patchInteractiveCard({ messageId: quickCardId, card });
              } else {
                await this._sendCardToOwner(card);
              }
            }
            return null;
          }
          this._setLastSelectedRepoId(matchedRepo.id);
          return await this._handleHashCodeQaDirect(syntheticMsg, matchedRepo, question, {
            branchHint,
            cardMsgId: quickCardId || null,
            syncContext,
          });
        }

        if (action === CARD_ACTIONS.SUBMIT_QUICK_HANDOFF) {
          const repos = this._reloadReposSafe();
          const repoId = String(formValues.repo_id ?? '').trim();
          const branchHint = String(formValues.branch_hint ?? '').trim();
          const rawQuestion = String(formValues.question ?? '').trim();
          const savedDraft = quickCardId ? this._quickCardDrafts.get(quickCardId) : null;
          const question =
            savedDraft?.question && rawQuestion
              ? `${savedDraft.question}\n\n补充说明：${rawQuestion}`
              : rawQuestion || savedDraft?.question || '';

          const matchedRepo = repos.find((r) => r.id === repoId);
          if (!matchedRepo || !question) {
            if (quickCardId && question.length > 900) {
              this._saveQuickCardDraft(quickCardId, { question });
            }
            const card = ensureCardWithinSizeLimit(
              buildQuickHandoffCard({
                repos,
                preselectedRepoId: repoId,
                prefilledQuestion: question,
                prefilledBranchHint: branchHint,
                notice: !matchedRepo
                  ? '⚠️ 请选择有效的目标仓库。'
                  : '⚠️ 请填写深度排查问题描述。',
              })
            );
            if (
              !syncContext?.tryConsume(card, {
                type: 'warning',
                content: !matchedRepo ? '请先选择目标仓库' : '请先填写问题描述',
              })
            ) {
              if (quickCardId) {
                await this.larkCli.patchInteractiveCard({ messageId: quickCardId, card });
              } else {
                await this._sendCardToOwner(card);
              }
            }
            return null;
          }
          if (quickCardId) {
            this._quickCardDrafts.delete(quickCardId);
          }

          const syntheticMsg = {
            message_id: event.event_id || event.message_id || `quick_handoff_${Date.now()}`,
            chat_id: event.chat_id || '',
            chat_type: 'p2p',
            sender_id: this.config.ownerOpenId,
            sender_type: 'user',
            message_type: 'text',
            content: question,
          };
          this._setLastSelectedRepoId(matchedRepo.id);
          return await this._handleTildeDirectHandoff(syntheticMsg, matchedRepo, question, {
            branchHint,
            cardMsgId: quickCardId || null,
            syncContext,
          });
        }

        if (action === CARD_ACTIONS.SUBMIT_QUICK_TASK) {
          const normalizedFormValues = { ...formValues };
          const taskSummaryRaw = String(
            normalizedFormValues.summary ?? normalizedFormValues.task_summary ?? ''
          ).trim();
          const taskDescRaw = String(
            normalizedFormValues.description ?? normalizedFormValues.task_description ?? ''
          ).trim();
          for (const dueKey of ['due', 'task_due', 'due_iso']) {
            if (normalizedFormValues[dueKey] !== undefined) {
              normalizedFormValues[dueKey] = normalizeFormDueDate(normalizedFormValues[dueKey]);
            }
          }
          const taskDueRaw = String(
            normalizedFormValues.due ?? normalizedFormValues.due_iso ?? ''
          ).trim();

          if (!taskSummaryRaw) {
            const card = ensureCardWithinSizeLimit(
              buildTaskPreviewCard({
                isQuickPanel: true,
                taskDraft: { summary: '', description: taskDescRaw, due_iso: taskDueRaw },
                notice: '⚠️ 请填写任务标题后再提交。',
              })
            );
            if (!syncContext?.tryConsume(card, { type: 'warning', content: '请先填写任务标题' })) {
              if (quickCardId) {
                await this.larkCli.patchInteractiveCard({ messageId: quickCardId, card });
              } else {
                await this._sendCardToOwner(card);
              }
            }
            return null;
          }

          const taskCase = this.db.createCase({
            state: CASE_STATES.ENRICHING,
            source_chat_id: event.chat_id || '',
            source_msg_id: event.event_id || event.message_id || '',
            source_sender_open_id: this.config.ownerOpenId,
            source_app_link: '',
            inbox_card_msg_id: quickCardId || null,
            triage_json: {
              intent: INTENTS.READY_TASK,
              summary: taskSummaryRaw,
              task_draft: { summary: taskSummaryRaw, description: taskDescRaw, due_iso: taskDueRaw },
            },
            payload: {
              trigger: 'bang_task',
              messages: [],
              ownerNotes: '',
            },
          });

          await this._sendOrPatchCaseCard(
            taskCase,
            buildProgressCard({
              title: '正在创建飞书任务',
              stageText: '⏳ 正在提交飞书待办任务...',
              caseId: taskCase.case_id,
              sourceLabel: formatCaseSourceLabel(taskCase, this.config.ownerOpenId),
            }),
            { syncContext, toast: { type: 'info', content: '正在创建飞书任务...' } }
          );

          try {
            const taskRes = await this.createTask({
              larkCli: this.larkCli,
              uatQueue: this.uatQueue,
              ownerOpenId: this.config.ownerOpenId,
              defaultTasklistGuid: this.config.defaultTasklistGuid || '',
              caseData: taskCase,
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
            const taskGuid = taskObj.guid || taskObj.task_id || '';
            const taskUrl = taskObj.url || '';
            const detailParts = [`**任务标题**：${taskSummaryRaw}`];
            if (taskDueRaw) detailParts.push(`**截止日期**：${taskDueRaw}`);
            if (taskGuid) detailParts.push(`**任务编号**：\`${taskGuid}\``);

            const completedTaskCase = this.db.updateCase(taskCase.case_id, {
              state: CASE_STATES.COMPLETED,
              payload: {
                ...(taskCase.payload || {}),
                createdTask: taskObj,
              },
            });
            this.db.appendAudit(taskCase.case_id, 'task_created', {
              guid: taskGuid,
              summary: taskSummaryRaw,
            });
            await this._sendOrPatchCaseCard(
              completedTaskCase,
              buildCompletedCard({
                title: '✅ 飞书任务已创建',
                detailMarkdown: detailParts.join('\n'),
                primaryActionUrl: taskUrl,
                primaryActionText: taskUrl ? '查看飞书任务' : '',
                sourceLabel: formatCaseSourceLabel(completedTaskCase, this.config.ownerOpenId),
              }),
              { allowTerminal: true }
            );
            return completedTaskCase;
          } catch (err) {
            this.db.updateCase(taskCase.case_id, { state: CASE_STATES.ERROR });
            await this._sendOrPatchCaseCard(
              taskCase,
              buildErrorCard({
                caseId: taskCase.case_id,
                title: '创建飞书任务失败',
                errorMessage: formatUserError(err, { allowIdeHandoff: false }),
                sourceLabel: formatCaseSourceLabel(taskCase, this.config.ownerOpenId),
              })
            );
            return this.db.getCase(taskCase.case_id);
          }
        }
      } finally {
        if (quickCardId) {
          this._activeQuickCardIds.delete(quickCardId);
        }
      }
    }

    let caseData = this._resolveCaseForCardAction(actionValue, event);
    if (!caseData) {
      this.logger.warn?.('[Orchestrator] card_action could not resolve target case:', event.message_id);
      syncContext?.tryConsume(null, { type: 'warning', content: '该卡片已过期或记录不存在' });
      return null;
    }

    const caseId = caseData.case_id;
    const clickedMsgId = typeof event.message_id === 'string' ? event.message_id.trim() : '';
    const latestCardMsgId =
      typeof caseData.inbox_card_msg_id === 'string' ? caseData.inbox_card_msg_id.trim() : '';
    if (clickedMsgId && latestCardMsgId && clickedMsgId !== latestCardMsgId) {
      this.logger.info?.(
        `[Orchestrator] Rejected stale case card action ${action} on ${clickedMsgId} (latest=${latestCardMsgId}) for case ${caseId}`
      );
      await this._rejectStaleCard({
        messageId: clickedMsgId,
        title: '历史卡片已失效',
        subtitle: formatCaseSourceLabel(caseData, this.config.ownerOpenId),
        reason: '该事项已有更新的卡片，本卡片已失效，请使用该事项的最新卡片继续操作。',
        toastText: '请使用该事项的最新卡片',
        syncContext,
      });
      return caseData;
    }

    // Reversible ignore: allow UNDO_IGNORE on IGNORED cases before terminal guard
    if (action === CARD_ACTIONS.UNDO_IGNORE) {
      if (caseData.state !== CASE_STATES.IGNORED) {
        syncContext?.tryConsume(null, { type: 'info', content: '该卡片当前未处于忽略状态' });
        return caseData;
      }
      const prevPayload = caseData.payload || {};
      let targetState = prevPayload.previousState || CASE_STATES.PENDING_APPROVAL;
      if (IN_FLIGHT_CASE_STATES.has(targetState) || TERMINAL_CASE_STATES.has(targetState)) {
        if (caseData.analysis) {
          targetState = CASE_STATES.PENDING_REPLY_REVIEW;
        } else if (caseData.triage?.intent === INTENTS.NEED_CLARIFICATION) {
          targetState = CASE_STATES.PENDING_CLARIFY;
        } else if (caseData.triage?.intent === INTENTS.READY_TASK) {
          targetState = CASE_STATES.PENDING_TASK_CONFIRM;
        } else {
          targetState = CASE_STATES.PENDING_APPROVAL;
        }
      }
      const { ok, caseData: restored } = this.db.transitionCase(caseId, [CASE_STATES.IGNORED], {
        state: targetState,
      });
      if (!ok) {
        syncContext?.tryConsume(null, { type: 'info', content: '卡片状态已变更' });
        return this.db.getCase(caseId);
      }
      this.db.appendAudit(caseId, 'undo_ignore', { restoredState: targetState });
      await this._renderCaseCardForState(restored, {
        syncContext,
        toast: { type: 'success', content: '已撤销忽略，恢复处理' },
      });
      return restored;
    }

    // Preemptive CANCEL_RERUN: abort in-flight re-analysis and restore previous analysis card
    if (action === CARD_ACTIONS.CANCEL_RERUN) {
      const prevAnalysis = caseData.payload?.previousAnalysis;
      if (caseData.state !== CASE_STATES.ANALYZING_CODE || !prevAnalysis) {
        syncContext?.tryConsume(null, { type: 'info', content: '当前没有可取消的重跑任务' });
        return caseData;
      }
      const prevPayload = caseData.payload || {};
      const restoredRepoId = prevPayload.previousRepoId || caseData.repo_id;
      const restoredBranch = prevPayload.previousBranch || prevPayload.selectedBranch || null;
      const { ok, caseData: restored } = this.db.transitionCase(
        caseId,
        [CASE_STATES.ANALYZING_CODE],
        {
          state: CASE_STATES.PENDING_REPLY_REVIEW,
          repo_id: restoredRepoId || null,
          analysis_json: prevAnalysis,
          payload: {
            ...prevPayload,
            ...(restoredBranch
              ? { selectedBranch: restoredBranch, selectedBranchRef: restoredBranch.ref || '' }
              : {}),
            previousAnalysis: null,
          },
        }
      );
      if (!ok) {
        syncContext?.tryConsume(null, { type: 'info', content: '当前卡片状态已变更' });
        return this.db.getCase(caseId);
      }
      this.agyRunner?.cancelByKey?.(caseId);
      this.db.appendAudit(caseId, 'cancel_rerun_restored');
      await this._renderCaseCardForState(restored, {
        syncContext,
        toast: { type: 'info', content: '已取消重跑，恢复上一版分析结果' },
      });
      return restored;
    }

    if (TERMINAL_CASE_STATES.has(caseData.state)) {
      this.logger.info?.(
        `[Orchestrator] Ignored card_action ${action} for terminal case ${caseId} (${caseData.state})`
      );
      syncContext?.tryConsume(null, { type: 'info', content: '该卡片已处理完成' });
      return caseData;
    }

    if (action === CARD_ACTIONS.IGNORE) {
      const prevState = caseData.state;
      const { ok, caseData: current } = this.db.transitionCase(
        caseId,
        NON_TERMINAL_STATES,
        {
          state: CASE_STATES.IGNORED,
          payload: {
            ...(caseData.payload || {}),
            previousState: prevState,
          },
        }
      );
      if (!ok) {
        syncContext?.tryConsume(null, { type: 'info', content: '该卡片状态已变更' });
        return this.db.getCase(caseId);
      }

      this._pendingSelectRepo.delete(caseId);
      this._pendingBranchOrSubmit.delete(caseId);
      this.agyRunner?.cancelByKey?.(caseId);
      this.db.appendAudit(caseId, 'ignored_by_owner', { previousState: prevState });

      const payload = current.payload || {};
      const enriched = payload.enriched || {};
      const sourceAppLink = current.source_app_link || enriched.sourceAppLink || '';
      await this._sendOrPatchCaseCard(
        current,
        buildCompletedCard({
          title: '已忽略',
          detailMarkdown: '该会话已标记为忽略，如系误碰可点击下方按钮撤销。',
          sourceAppLink,
          sourceLabel: formatCaseSourceLabel(current, this.config.ownerOpenId),
          undoIgnoreCaseId: caseId,
          tagText: '已忽略',
          template: 'grey',
        }),
        {
          allowTerminal: true,
          syncContext,
          toast: { type: 'info', content: '已忽略，可随时撤销' },
        }
      );
      return current;
    }

    const WAITABLE_FOLLOWUP_ACTIONS = new Set([
      CARD_ACTIONS.SELECT_REPO,
      CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      CARD_ACTIONS.HANDOFF_DEEP_QA,
    ]);
    if (!_fromQueue && WAITABLE_FOLLOWUP_ACTIONS.has(action)) {
      const waitDeadline = Date.now() + 1500;
      while (this._activeCaseActions.get(caseId) === CARD_ACTIONS.SELECT_BRANCH) {
        const remainingMs = waitDeadline - Date.now();
        if (remainingMs <= 0) break;
        const inFlightPromise = this._activeCasePromises.get(caseId);
        if (!inFlightPromise) break;
        let waitTimer = null;
        await Promise.race([
          inFlightPromise,
          new Promise((r) => {
            waitTimer = setTimeout(r, remainingMs);
          }),
        ]);
        if (waitTimer) clearTimeout(waitTimer);
      }
      caseData = this.db.getCase(caseId);
      if (!caseData || TERMINAL_CASE_STATES.has(caseData.state)) {
        syncContext?.tryConsume(null, { type: 'info', content: '该卡片已处理完成' });
        return caseData;
      }
    }

    if (this._activeCaseActions.has(caseId)) {
      const activeAction = this._activeCaseActions.get(caseId);
      if (
        action === CARD_ACTIONS.SELECT_REPO &&
        activeAction === CARD_ACTIONS.SELECT_REPO
      ) {
        this._pendingSelectRepo.set(caseId, event);
        this._pendingBranchOrSubmit.delete(caseId);
        this.logger.info?.(
          `[Orchestrator] Coalesced rapid select_repo for case ${caseId} -> ${actionValue.repoId || ''}`
        );
        syncContext?.tryConsume(null, { type: 'info', content: '正在切换仓库...' });
        return this.db.getCase(caseId);
      }
      if (
        action === CARD_ACTIONS.SELECT_BRANCH &&
        (activeAction === CARD_ACTIONS.SELECT_BRANCH || activeAction === CARD_ACTIONS.SELECT_REPO)
      ) {
        this._pendingBranchOrSubmit.set(caseId, event);
        this.logger.info?.(
          `[Orchestrator] Queued select_branch for case ${caseId} behind ${activeAction}`
        );
        syncContext?.tryConsume(null, { type: 'info', content: '正在切换分支...' });
        return this.db.getCase(caseId);
      }
      if (
        activeAction === CARD_ACTIONS.SELECT_BRANCH &&
        WAITABLE_FOLLOWUP_ACTIONS.has(action)
      ) {
        this._pendingBranchOrSubmit.set(caseId, event);
        this.logger.info?.(
          `[Orchestrator] Queued ${action} for case ${caseId} behind select_branch`
        );
        syncContext?.tryConsume(null, { type: 'info', content: '正在保存分支后继续...' });
        return this.db.getCase(caseId);
      }
      this.logger.info?.(
        `[Orchestrator] Ignored concurrent card_action ${action} for in-flight case ${caseId}`
      );
      syncContext?.tryConsume(null, { type: 'info', content: '正在处理中，请稍候' });
      return this.db.getCase(caseId);
    }

    let releaseActivePromise;
    const activePromise = new Promise((resolve) => {
      releaseActivePromise = resolve;
    });
    this._activeCaseActions.set(caseId, action);
    this._activeCasePromises.set(caseId, activePromise);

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
            this.db.appendAudit(caseId, 'lookup_no_p2p', { label: candidate.label || '' });
            const noticeText = `⚠️ **${candidate.label || candidate.userId}** 暂无私聊会话记录，无法拉取私聊消息。请在下方改选其他候选对象，或发送 \`@群:群名称\` 查找你们的共同群聊。`;
            await this._sendOrPatchCaseCard(
              caseData,
              buildTargetPickerCard({
                caseId,
                query: payload.lookupQuery?.targetQuery || '',
                candidates,
                notice: noticeText,
              }),
              {
                syncContext,
                toast: { type: 'warning', content: '该同事暂无私聊记录，请改选其他对象' },
              }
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
              sourceLabel: formatCaseSourceLabel(current, this.config.ownerOpenId),
            }),
            { syncContext }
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
              sourceLabel: formatCaseSourceLabel(current, this.config.ownerOpenId),
            }),
            { syncContext }
          );
          await this._runDemandWindowPipeline(current, payload.lookupTarget, {
            extraMessagesCount: nextExtra,
          });
          break;
        }

        case CARD_ACTIONS.SELECT_BRANCH: {
          if (
            caseData.state !== CASE_STATES.PENDING_APPROVAL &&
            caseData.state !== CASE_STATES.PENDING_REPO_SELECT
          ) {
            this.logger.info?.(
              `[Orchestrator] Ignored SELECT_BRANCH for case ${caseId} in state ${caseData.state}`
            );
            syncContext?.tryConsume(null, {
              type: 'info',
              content: '当前卡片状态已变更，请查看最新卡片',
            });
            break;
          }

          const rawSelected =
            event.option !== undefined && event.option !== ''
              ? event.option
              : actionValue.branchRef ?? '';
          const selectedRef = String(rawSelected).trim();
          if (!selectedRef) {
            syncContext?.tryConsume(null, {
              type: 'warning',
              content: '分支选择无效，请重新选择',
            });
            break;
          }

          const currentRepoId = payload.selectedRepoId || '';
          const actionRepoId = typeof actionValue.repoId === 'string' ? actionValue.repoId.trim() : '';
          if (actionRepoId && currentRepoId && actionRepoId !== currentRepoId) {
            this.logger.info?.(
              `[Orchestrator] Ignored stale SELECT_BRANCH for case ${caseId}: callback repo=${actionRepoId}, current repo=${currentRepoId}`
            );
            syncContext?.tryConsume(null, {
              type: 'info',
              content: '当前仓库已切换，请查看最新卡片',
            });
            break;
          }

          const targetRepoId =
            currentRepoId ||
            actionRepoId ||
            payload.recommendedRepoId ||
            caseData.repo_id ||
            '';
          const repos = this._reloadReposSafe();
          const repo = repos.find((r) => r.id === targetRepoId) || null;

          let snapshot = null;
          if (repo) {
            try {
              const branches = await this.gitManager.listRepoBranches(repo.path);
              if (this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
                break;
              }
              const matched = (Array.isArray(branches) ? branches : []).find(
                (b) =>
                  b.ref === selectedRef ||
                  b.refShort === selectedRef ||
                  b.shortName === selectedRef
              );
              if (matched) {
                snapshot = {
                  ref: matched.ref,
                  shortName: matched.shortName || '',
                  refShort: matched.refShort || '',
                  shortSha: matched.shortSha || '',
                  fullSha: matched.fullSha || '',
                  source: matched.source || '',
                  hasDivergedPeer: Boolean(matched.hasDivergedPeer),
                  displayName: formatBranchDisplay(matched),
                };
              }
            } catch (err) {
              this.logger.warn?.(
                `[Orchestrator] SELECT_BRANCH listRepoBranches failed for ${repo.id}:`,
                err?.message || err
              );
            }
          }

          const latestCase = this.db.getCase(caseId);
          if (!latestCase || latestCase.state === CASE_STATES.IGNORED) {
            break;
          }
          if (
            latestCase.state !== CASE_STATES.PENDING_APPROVAL &&
            latestCase.state !== CASE_STATES.PENDING_REPO_SELECT
          ) {
            syncContext?.tryConsume(null, {
              type: 'info',
              content: '当前卡片状态已变更，请查看最新卡片',
            });
            break;
          }

          const latestPayload = latestCase.payload || {};
          const latestRepoId = latestPayload.selectedRepoId || '';
          if (actionRepoId && latestRepoId && actionRepoId !== latestRepoId) {
            this.logger.info?.(
              `[Orchestrator] Ignored stale SELECT_BRANCH after await for case ${caseId}: callback repo=${actionRepoId}, latest repo=${latestRepoId}`
            );
            syncContext?.tryConsume(null, {
              type: 'info',
              content: '当前仓库已切换，请查看最新卡片',
            });
            break;
          }
          this.db.updateCase(caseId, {
            payload: {
              ...latestPayload,
              selectedRepoId: repo?.id || targetRepoId,
              selectedBranchRef: selectedRef,
              selectedBranch: snapshot || null,
            },
          });

          const displayName =
            snapshot?.displayName || selectedRef.replace(/^refs\/(heads|remotes)\//, '');
          syncContext?.tryConsume(null, {
            type: 'success',
            content: `已选分支：${displayName}`,
          });
          break;
        }

        case CARD_ACTIONS.TOGGLE_APPROVAL_ADVANCED: {
          if (
            caseData.state !== CASE_STATES.PENDING_APPROVAL &&
            caseData.state !== CASE_STATES.PENDING_REPO_SELECT
          ) {
            syncContext?.tryConsume(null, {
              type: 'info',
              content: '当前卡片状态已变更，请查看最新卡片',
            });
            break;
          }
          const expanded = Boolean(actionValue.expanded);
          await this._renderPlatformBranchApprovalCard(caseData, {
            showAdvancedOptions: expanded,
            syncContext,
            toast: {
              type: 'info',
              content: expanded ? '已展开分支搜索与补充说明' : '已收起高级选项',
            },
          });
          break;
        }

        case CARD_ACTIONS.APPLY_APPROVAL_OPTIONS: {
          if (
            caseData.state !== CASE_STATES.PENDING_APPROVAL &&
            caseData.state !== CASE_STATES.PENDING_REPO_SELECT
          ) {
            syncContext?.tryConsume(null, {
              type: 'info',
              content: '当前卡片状态已变更，请查看最新卡片',
            });
            break;
          }
          const branchInput = String(formValues.branch_input ?? '').trim();
          const hasGuidanceField = Object.prototype.hasOwnProperty.call(formValues, 'extra_guidance');
          const guidance = hasGuidanceField ? String(formValues.extra_guidance ?? '').trim() : String(payload.ownerNotes || '').trim();
          const targetRepoId =
            payload.selectedRepoId ||
            payload.recommendedRepoId ||
            caseData.repo_id ||
            '';
          const repos = this._reloadReposSafe();
          const repo = repos.find((r) => r.id === targetRepoId) || null;

          let workingCase = hasGuidanceField
            ? this.db.updateCase(caseId, {
                payload: {
                  ...payload,
                  ownerNotes: guidance,
                },
              })
            : caseData;

          if (branchInput && repo && getSourceAdapter(repo).supportsBranches) {
            let branches = await this.gitManager.listRepoBranches(repo.path);
            let resolved = this.gitManager.resolveManualBranchInput(branches, branchInput);
            if (resolved.status === 'not_found') {
              branches = await this.gitManager.listRepoBranches(repo.path, { bypassCache: true });
              resolved = this.gitManager.resolveManualBranchInput(branches, branchInput);
            }
            if (resolved.status === 'exact' || resolved.status === 'unique') {
              const matched = resolved.branch;
              const branchDisplay = formatBranchDisplay(matched);
              const snapshot = {
                ref: matched.ref,
                shortName: matched.shortName || '',
                refShort: matched.refShort || '',
                shortSha: matched.shortSha || '',
                fullSha: matched.fullSha || '',
                source: matched.source || '',
                hasDivergedPeer: Boolean(matched.hasDivergedPeer),
                displayName: branchDisplay,
              };
              workingCase = this.db.updateCase(caseId, {
                payload: {
                  ...(workingCase.payload || {}),
                  selectedRepoId: repo.id,
                  selectedBranchRef: matched.ref,
                  selectedBranch: snapshot,
                },
              });
              await this._renderPlatformBranchApprovalCard(workingCase, {
                selectedRepoId: repo.id,
                autoSelectOverride: matched.ref,
                showAdvancedOptions: false,
                branchNotice: `✅ 已定位分支 \`${branchDisplay}\`${guidance ? ' 并保存补充提示' : ''}，可直接点击下方按钮开始。`,
                syncContext,
                toast: { type: 'success', content: `已定位分支：${branchDisplay}` },
              });
              break;
            }
            if (resolved.status === 'ambiguous') {
              const customOptions = resolved.matches.map((b) => ({
                value: b.ref,
                text: formatBranchOptionLabel(b, { matchedHint: true }),
                branch: b,
              }));
              await this._renderPlatformBranchApprovalCard(workingCase, {
                selectedRepoId: repo.id,
                customBranchOptions: customOptions,
                autoSelectOverride: '',
                branchInputDefault: '',
                showAdvancedOptions: false,
                branchNotice: `⚠️ 关键词 \`${branchInput}\` 命中 ${resolved.totalMatches} 个分支，请在上方下拉列表中选择。`,
                syncContext,
                toast: {
                  type: 'warning',
                  content: `命中 ${resolved.totalMatches} 个分支，请从下拉列表选择`,
                },
              });
              break;
            }
            const errNotice =
              resolved.status === 'invalid'
                ? `⚠️ 分支名称格式不合法（${resolved.reason}），请重新输入。`
                : `⚠️ 未找到与 \`${branchInput}\` 匹配的分支，请核对名称或从下拉列表选择。`;
            await this._renderPlatformBranchApprovalCard(workingCase, {
              selectedRepoId: repo.id,
              branchInputDefault: branchInput,
              showAdvancedOptions: true,
              branchNotice: errNotice,
              syncContext,
              toast: { type: 'warning', content: '未找到匹配分支，请核对后重试' },
            });
            break;
          }

          await this._renderPlatformBranchApprovalCard(workingCase, {
            showAdvancedOptions: false,
            branchNotice: guidance ? '✅ 已保存补充分析提示（快速查代码与 IDE 深查均生效）。' : '',
            syncContext,
            toast: { type: 'success', content: '已保存设置' },
          });
          break;
        }

        case CARD_ACTIONS.APPROVE_RECOMMENDED_REPO: {
          if (
            caseData.state !== CASE_STATES.PENDING_APPROVAL &&
            caseData.state !== CASE_STATES.PENDING_REPO_SELECT
          ) {
            this.logger.info?.(
              `[Orchestrator] Ignored APPROVE_RECOMMENDED_REPO for case ${caseId} in state ${caseData.state}`
            );
            syncContext?.tryConsume(null, {
              type: 'info',
              content: '当前卡片状态已变更，请查看最新卡片',
            });
            break;
          }

          const resolved = await this._resolveApprovalRepoAndBranch(caseData, {
            actionValue,
            formValues,
            syncContext,
          });
          if (!resolved.ok) {
            break;
          }

          await this._analyzeCaseRepo(
            resolved.workingCase,
            resolved.repo.id,
            resolved.nextNotes,
            [CASE_STATES.PENDING_APPROVAL, CASE_STATES.PENDING_REPO_SELECT],
            { branch: resolved.targetBranch, syncContext }
          );
          break;
        }

        case CARD_ACTIONS.HANDOFF_DEEP_QA: {
          const allowedHandoffStates = [
            CASE_STATES.PENDING_APPROVAL,
            CASE_STATES.PENDING_REPO_SELECT,
            CASE_STATES.PENDING_REPLY_REVIEW,
            CASE_STATES.ERROR,
          ];
          if (!allowedHandoffStates.includes(caseData.state)) {
            this.logger.info?.(
              `[Orchestrator] Ignored HANDOFF_DEEP_QA for case ${caseId} in state ${caseData.state}`
            );
            syncContext?.tryConsume(null, {
              type: 'info',
              content: '当前卡片状态已变更，请查看最新卡片',
            });
            break;
          }

          const fromDirectContext =
            caseData.state === CASE_STATES.PENDING_REPLY_REVIEW ||
            caseData.state === CASE_STATES.ERROR;
          let workingCase = caseData;
          let repo = null;
          let targetBranch = null;
          let nextNotes = String(payload.ownerNotes || '').trim();

          if (fromDirectContext) {
            const firstTriageRepoId = Array.isArray(caseData.triage?.recommended_repo_ids)
              ? caseData.triage.recommended_repo_ids[0]
              : '';
            const targetRepoId =
              actionValue.repoId ||
              caseData.repo_id ||
              payload.selectedRepoId ||
              payload.recommendedRepoId ||
              firstTriageRepoId ||
              '';
            const repos = this._reloadReposSafe();
            repo = repos.find((r) => r.id === targetRepoId) || null;
            if (repo && !getSourceAdapter(repo).supportsIdeHandoff) {
              syncContext?.tryConsume(null, {
                type: 'info',
                content: '知识库暂不支持转交 IDE，请直接使用快速检索',
              });
              break;
            }
            targetBranch = payload.selectedBranch || null;
            if (repo && (!targetBranch || !targetBranch.ref)) {
              const branches = await this.gitManager.listRepoBranches(repo.path).catch(() => []);
              const savedRef = String(payload.selectedBranchRef || '').trim();
              const matchedSaved = savedRef
                ? branches.find(
                    (b) =>
                      b.ref === savedRef || b.refShort === savedRef || b.shortName === savedRef
                  )
                : null;
              targetBranch =
                matchedSaved || branches.find((b) => b.isCheckedOut) || branches[0] || null;
            }
            if (!repo || !targetBranch?.ref) {
              const resolved = await this._resolveApprovalRepoAndBranch(caseData, {
                actionValue,
                formValues,
                syncContext,
              });
              if (!resolved.ok || this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
                break;
              }
              workingCase = resolved.workingCase;
              repo = resolved.repo;
              targetBranch = resolved.targetBranch;
              nextNotes = resolved.nextNotes;
            } else if (caseData.state === CASE_STATES.PENDING_REPLY_REVIEW) {
              const prelim = String(caseData.analysis?.internal_analysis || '').trim();
              if (prelim) {
                nextNotes = [nextNotes, `[快速排查初步线索]\n${prelim.slice(0, 1000)}`]
                  .filter(Boolean)
                  .join('\n\n');
              }
            }
          } else {
            const resolved = await this._resolveApprovalRepoAndBranch(caseData, {
              actionValue,
              formValues,
              syncContext,
            });
            if (!resolved.ok || this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
              break;
            }
            workingCase = resolved.workingCase;
            repo = resolved.repo;
            targetBranch = resolved.targetBranch;
            nextNotes = resolved.nextNotes;
          }

          if (!getSourceAdapter(repo).supportsIdeHandoff) {
            syncContext?.tryConsume(null, {
              type: 'info',
              content: '知识库暂不支持转交 IDE，请直接使用快速检索',
            });
            break;
          }

          const branchDisplay = formatBranchDisplay(targetBranch);
          const repoLabel = repo.label || repo.id;
          const selectedBranchSnapshot = {
            ref: targetBranch.ref,
            shortName: targetBranch.shortName || '',
            refShort: targetBranch.refShort || '',
            shortSha: targetBranch.shortSha || '',
            fullSha: targetBranch.fullSha || '',
            source: targetBranch.source || '',
            hasDivergedPeer: Boolean(targetBranch.hasDivergedPeer),
            displayName: branchDisplay,
          };

          const progressCardPayload = buildProgressCard({
            title: '正在生成深度排查交接',
            stageText: '⏳ 正在生成本机 IDE 深度排查上下文...',
            caseId,
            sourceLabel: formatCaseSourceLabel(workingCase, this.config.ownerOpenId),
          });
          let progressTimer = null;
          let progressPromise = null;
          let progressSyncSentAt = 0;

          if (syncContext && !syncContext.isSettled()) {
            progressTimer = setTimeout(() => {
              if (syncContext.isSettled() || this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
                return;
              }
              progressSyncSentAt = Date.now();
              progressPromise = this._sendOrPatchCaseCard(workingCase, progressCardPayload, {
                syncContext,
                toast: { type: 'info', content: '正在生成深度排查交接...' },
              }).catch(() => {});
            }, 1300);
            progressTimer.unref?.();
          } else {
            await this._sendOrPatchCaseCard(workingCase, progressCardPayload, {
              syncContext,
              toast: { type: 'info', content: '正在生成深度排查交接...' },
            });
          }

          if (this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
            if (progressTimer) clearTimeout(progressTimer);
            if (progressPromise) await progressPromise;
            break;
          }

          const projectSubdir = resolveRepoProjectSubdir(repo.path, repo.projectSubdir);
          const rawFocusHint = String(workingCase.payload?.lookupQuery?.focusHint || '').trim();
          const trimmedNotes = String(nextNotes || '').trim();
          const safeFocusHint =
            rawFocusHint &&
            (trimmedNotes === rawFocusHint || trimmedNotes.startsWith(`${rawFocusHint}\n`))
              ? ''
              : rawFocusHint;

          const handoffCaseData = {
            ...workingCase,
            payload: {
              ...(workingCase.payload || {}),
              problem_summary:
                workingCase.payload?.problem_summary ||
                workingCase.payload?.demand?.problem_summary ||
                workingCase.triage?.problem_summary ||
                workingCase.triage?.summary ||
                '',
              demand_summary:
                workingCase.payload?.demand_summary ||
                workingCase.payload?.demand?.demand_summary ||
                workingCase.triage?.demand_summary ||
                '',
              combinedText:
                workingCase.payload?.combinedText ||
                workingCase.payload?.enriched?.combinedText ||
                '',
              attachments:
                workingCase.payload?.attachments ||
                workingCase.payload?.enriched?.attachments ||
                [],
            },
          };

          let headSha = '';
          try {
            const headRes =
              typeof this.gitManager?.getHeadCommitSha === 'function'
                ? await this.gitManager.getHeadCommitSha(repo.path)
                : repo.path && fs.existsSync(repo.path)
                  ? await getHeadCommitSha(repo.path)
                  : { ok: false, commitSha: '' };
            if (headRes?.ok && headRes.commitSha) {
              headSha = String(headRes.commitSha).trim();
            }
          } catch {
            headSha = '';
          }
          const branchMismatchWarning = buildBranchMismatchWarning({
            headSha,
            targetBranch,
            repoLabel,
          });

          const prompt = buildDeepHandoffPrompt({
            caseData: handoffCaseData,
            repo,
            projectSubdir,
            branch: targetBranch,
            ownerNotes: nextNotes,
            focusHint: safeFocusHint,
            branchMismatchWarning,
          });

          const handoffOpts = {
            caseId,
            prompt,
            repo,
            projectSubdir,
            branch: targetBranch,
            writeClipboardFn: this.writeClipboard,
            conversationServiceUrl: this.config.ideHandoff?.conversationServiceUrl,
            csrfToken: this.config.ideHandoff?.csrfToken,
          };
          if (this.config.ideHandoff?.handoffDir) {
            handoffOpts.handoffDir = this.config.ideHandoff.handoffDir;
          }
          let handoffRes;
          try {
            handoffRes = await executeDeepHandoff(handoffOpts);
          } finally {
            if (progressTimer) clearTimeout(progressTimer);
          }
          if (progressPromise) {
            await progressPromise;
          }

          if (this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
            break;
          }

          if (progressSyncSentAt > 0) {
            const elapsedSinceSync = Date.now() - progressSyncSentAt;
            if (elapsedSinceSync < 500) {
              await new Promise((resolve) => {
                setTimeout(resolve, 500 - elapsedSinceSync);
              });
            }
            if (this.db.getCase(caseId)?.state === CASE_STATES.IGNORED) {
              break;
            }
          }

          const { ok: handoffSaved, caseData: completedCase } = this.db.transitionCase(
            caseId,
            allowedHandoffStates,
            {
              state: CASE_STATES.COMPLETED,
              repo_id: repo.id,
              agy_conversation_id: handoffRes.conversationId || null,
              payload: {
                ...(workingCase.payload || {}),
                selectedRepoId: repo.id,
                selectedBranchRef: targetBranch.ref,
                selectedBranch: selectedBranchSnapshot,
                deepHandoff: handoffRes,
              },
            }
          );
          if (!handoffSaved) {
            break;
          }

          this.db.appendAudit(caseId, 'deep_handoff_created', {
            repoId: repo.id,
            branchRef: targetBranch.ref,
            projectSubdir,
            mode: handoffRes.mode,
            filePath: handoffRes.filePath,
            conversationId: handoffRes.conversationId || null,
          });

          const resolvedProjectPath =
            projectSubdir === '.'
              ? path.resolve(repo.path)
              : path.resolve(repo.path, projectSubdir);
          const modeLabel =
            handoffRes.mode === 'conversation_service'
              ? `Antigravity 会话服务直连（Conversation ID: \`${handoffRes.conversationId || '-'}\`）`
              : '本地文件 + 剪贴板交接（`clipboard_file`）';
          const detailLines = [
            ...(branchMismatchWarning ? [branchMismatchWarning, ''] : []),
            `- **交接模式**：${modeLabel}`,
            `- **目标仓库 / 子目录**：\`${repoLabel}\`（\`${projectSubdir}\`）`,
            `- **目标分支**：\`${branchDisplay}${targetBranch.shortSha ? ` @ ${targetBranch.shortSha}` : ''}\``,
            `- **交接文件路径**：\`${handoffRes.filePath}\``,
            `- **剪贴板状态**：${handoffRes.copiedToClipboard ? '✅ 已复制到剪贴板' : '⚠️ 未复制到剪贴板，请直接读取上方文件'}`,
            '',
            '**打开 Antigravity IDE 指引**：',
            handoffRes.mode === 'conversation_service'
              ? `已在 Antigravity IDE 创建深度排查会话，可使用 \`agy "${resolvedProjectPath}"\` 或在 IDE 中打开该工作区继续排查。`
              : `请使用 \`agy "${resolvedProjectPath}"\` 打开 Antigravity IDE，按 \`Ctrl+V\` 粘贴提示词（或直接打开 \`${handoffRes.filePath}\`）开始深度排查。`,
          ];

          await this._sendOrPatchCaseCard(
            completedCase,
            buildCompletedCard({
              title: '🚀 已转交 Antigravity 深度排查',
              detailMarkdown: detailLines.join('\n'),
              sourceAppLink,
              sourceLabel: formatCaseSourceLabel(completedCase, this.config.ownerOpenId),
            }),
            {
              allowTerminal: true,
              syncContext,
              toast: { type: 'success', content: '已转交深度排查' },
            }
          );
          break;
        }

        case CARD_ACTIONS.SELECT_REPO: {
          this._pendingBranchOrSubmit.delete(caseId);
          const nextRepoId = actionValue.repoId || '';
          const { ok, caseData: current } = this.db.transitionCase(
            caseId,
            [
              CASE_STATES.PENDING_APPROVAL,
              CASE_STATES.PENDING_REPO_SELECT,
              CASE_STATES.PENDING_REPLY_REVIEW,
              CASE_STATES.ERROR,
            ],
            {
              state: CASE_STATES.PENDING_APPROVAL,
              repo_id: nextRepoId || null,
              agy_conversation_id: null,
              payload: {
                ...payload,
                selectedRepoId: nextRepoId,
                selectedBranchRef: '',
                selectedBranch: null,
              },
            }
          );
          if (!ok) break;

          let targetRepo = (Array.isArray(this.config.repos) ? this.config.repos : []).find(
            (r) => r.id === nextRepoId
          );
          if (!targetRepo && nextRepoId) {
            targetRepo = this._reloadReposSafe().find((r) => r.id === nextRepoId) || null;
          }
          const repoLabel = targetRepo?.label || nextRepoId;
          await this._renderPlatformBranchApprovalCard(current, {
            selectedRepoId: nextRepoId,
            syncContext,
            toast: repoLabel ? { type: 'success', content: `已切换仓库：${repoLabel}` } : null,
          });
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
                sourceLabel: formatCaseSourceLabel(currentCase, this.config.ownerOpenId),
              }),
              { syncContext }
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

          const savedBranch = payload.selectedBranch;
          const reanalyzeRepoObj = targetRepoId
            ? this._reloadReposSafe().find((r) => r.id === targetRepoId) || null
            : null;
          const reanalyzeSupportsBranches = reanalyzeRepoObj
            ? Boolean(getSourceAdapter(reanalyzeRepoObj).supportsBranches)
            : true;
          if (savedBranch?.ref || !reanalyzeSupportsBranches) {
            // Snapshot previous analysis before re-running so user can cancel and restore
            let caseForReanalyze = caseData;
            if (caseData.state === CASE_STATES.PENDING_REPLY_REVIEW && caseData.analysis) {
              caseForReanalyze = this.db.updateCase(caseId, {
                payload: {
                  ...payload,
                  previousAnalysis: caseData.analysis,
                  previousRepoId: caseData.repo_id || targetRepoId,
                  previousBranch: reanalyzeSupportsBranches ? savedBranch : null,
                },
              });
            }
            await this._analyzeCaseRepo(
              caseForReanalyze,
              targetRepoId,
              undefined,
              [CASE_STATES.PENDING_REPLY_REVIEW, CASE_STATES.ERROR],
              { branch: reanalyzeSupportsBranches ? savedBranch : null, syncContext }
            );
          } else {
            const { ok, caseData: current } = this.db.transitionCase(
              caseId,
              [CASE_STATES.PENDING_REPLY_REVIEW, CASE_STATES.ERROR],
              {
                state: CASE_STATES.PENDING_APPROVAL,
                payload: {
                  ...payload,
                  selectedRepoId: targetRepoId || '',
                },
              }
            );
            if (ok) {
              await this._renderPlatformBranchApprovalCard(current, {
                selectedRepoId: targetRepoId || '',
                syncContext,
              });
            }
          }
          break;
        }

        case CARD_ACTIONS.SWITCH_REPO: {
          const { ok, caseData: current } = this.db.transitionCase(
            caseId,
            [
              CASE_STATES.PENDING_APPROVAL,
              CASE_STATES.PENDING_REPLY_REVIEW,
              CASE_STATES.PENDING_REPO_SELECT,
              CASE_STATES.ERROR,
            ],
            {
              state: CASE_STATES.PENDING_APPROVAL,
              agy_conversation_id: null,
              payload: {
                ...payload,
                selectedRepoId:
                  payload.selectedRepoId || caseData.repo_id || payload.recommendedRepoId || '',
              },
            }
          );
          if (!ok) break;

          await this._renderPlatformBranchApprovalCard(current, { syncContext });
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
            }),
            { syncContext }
          );
          break;
        }

        case CARD_ACTIONS.CONVERT_TO_CODE_QA: {
          const { ok, caseData: current } = this.db.transitionCase(
            caseId,
            [
              CASE_STATES.PENDING_TASK_CONFIRM,
              CASE_STATES.PENDING_CLARIFY,
              CASE_STATES.PENDING_APPROVAL,
              CASE_STATES.ERROR,
            ],
            {
              state: CASE_STATES.PENDING_APPROVAL,
              payload: {
                ...payload,
                selectedRepoId:
                  payload.selectedRepoId || caseData.repo_id || payload.recommendedRepoId || '',
              },
            }
          );
          if (!ok) break;

          await this._renderPlatformBranchApprovalCard(current, { syncContext });
          break;
        }

        case CARD_ACTIONS.APPLY_PENDING_FOLLOWUPS: {
          const queued = Array.isArray(payload.queuedQuotedReplies)
            ? payload.queuedQuotedReplies
            : [];
          if (queued.length === 0) {
            syncContext?.tryConsume(null, { type: 'info', content: '当前没有待带入的补充信息' });
            break;
          }
          syncContext?.tryConsume(null, {
            type: 'info',
            content: `正在带入 ${queued.length} 条暂存补充...`,
          });
          await this._drainQueuedQuotedReplies(caseId);
          break;
        }

        case CARD_ACTIONS.FORCE_ANALYZE_WAITING: {
          const { ok, caseData: resumed } = this.db.transitionCase(
            caseId,
            [CASE_STATES.WAITING_MORE],
            {
              state: CASE_STATES.ENRICHING,
              payload: {
                ...payload,
                ownerNotes: [
                  payload.ownerNotes,
                  '负责人要求立即基于当前已收到的消息开始分析，请勿再返回 WAIT_MORE。',
                ]
                  .filter(Boolean)
                  .join('\n'),
              },
            }
          );
          if (!ok) {
            syncContext?.tryConsume(null, { type: 'info', content: '当前卡片状态已变更' });
            break;
          }
          this.db.appendAudit(caseId, 'force_analyze_waiting');
          await this._sendOrPatchCaseCard(
            resumed,
            buildProgressCard({
              title: '正在立即分析',
              stageText: '⏳ 已按你的要求基于当前消息立即分拣分析...',
              caseId,
              sourceLabel: formatCaseSourceLabel(resumed, this.config.ownerOpenId),
            }),
            { syncContext, toast: { type: 'info', content: '正在立即分析...' } }
          );
          await this._triageAndRoute(resumed);
          break;
        }

        case CARD_ACTIONS.CONFIRM_COPY_REPLY: {
          if (caseData.state !== CASE_STATES.PENDING_REPLY_REVIEW) {
            syncContext?.tryConsume(null, {
              type: 'info',
              content: '当前卡片状态已变更，请查看最新卡片',
            });
            break;
          }

          const rawFormReply =
            typeof formValues.reply_draft === 'string'
              ? formValues.reply_draft.trim()
              : typeof formValues.reply === 'string'
                ? formValues.reply.trim()
                : '';
          const originalDraft = String(caseData.analysis?.external_reply_draft ?? '');

          let textToCopy = rawFormReply || originalDraft;
          if (originalDraft.length > 900 && rawFormReply) {
            textToCopy = `${originalDraft}\n\n补充备注：${rawFormReply}`;
          }

          // Non-destructive unified copy: simultaneously write Windows clipboard AND send 1 clean plain-text bubble
          let clipboardOk = false;
          try {
            await this.writeClipboard(textToCopy);
            clipboardOk = true;
          } catch (clipErr) {
            this.logger.warn?.(
              `[Orchestrator] writeClipboard failed for ${caseId}:`,
              clipErr?.message || clipErr
            );
          }
          await this._sendPlainTextToOwner(textToCopy, `copy-reply-${caseId}-${Date.now()}`);

          const updatedAnalysis = {
            ...(caseData.analysis || {}),
            external_reply_draft: textToCopy,
          };
          const current = this.db.updateCase(caseId, {
            analysis_json: updatedAnalysis,
            payload: {
              ...payload,
              lastCopiedReply: textToCopy,
              copiedReplyAt: Date.now(),
            },
          });
          this.db.appendAudit(caseId, 'reply_copied', {
            length: textToCopy.length,
            clipboardOk,
          });

          const repos = Array.isArray(this.config.repos) ? this.config.repos : [];
          const repoObj = repos.find((r) => r.id === (current.repo_id || payload.selectedRepoId));
          const repoLabel = repoObj?.label || current.repo_id || payload.selectedRepoId || '未知仓库';
          const branchDisplay = payload.selectedBranch?.displayName || '';
          const shortSha = payload.selectedBranch?.shortSha || '';
          const pendingFollowupsCount = Array.isArray(current.payload?.queuedQuotedReplies)
            ? current.payload.queuedQuotedReplies.length
            : 0;

          await this._sendOrPatchCaseCard(
            current,
            buildReplyReviewCard({
              caseId,
              repoLabel,
              branchLabel: branchDisplay,
              commitSha: shortSha,
              internalAnalysis: String(updatedAnalysis.internal_analysis || ''),
              evidenceFiles: updatedAnalysis.evidence_files || [],
              externalReplyDraft: textToCopy,
              sourceAppLink,
              sourceLabel: formatCaseSourceLabel(current, this.config.ownerOpenId),
              confidence: updatedAnalysis.confidence || '',
              checkedMacros: Array.isArray(updatedAnalysis.checked_macros)
                ? updatedAnalysis.checked_macros
                : [],
              needsMoreInfo: Boolean(updatedAnalysis.needs_more_info),
              followupQuestions: Array.isArray(updatedAnalysis.followup_questions)
                ? updatedAnalysis.followup_questions
                : [],
              copiedToClipboard: true,
              showHandoffButton: repoObj ? Boolean(getSourceAdapter(repoObj).supportsIdeHandoff) : true,
              pendingFollowupsCount,
            }),
            {
              syncContext,
              toast: clipboardOk
                ? { type: 'success', content: '已写入剪贴板并发送纯文本，可直接粘贴或长按复制' }
                : { type: 'warning', content: '剪贴板写入失败，已发送纯文本供复制' },
            }
          );
          break;
        }

        case CARD_ACTIONS.COPY_FOLLOWUP: {
          if (caseData.state !== CASE_STATES.PENDING_CLARIFY) {
            syncContext?.tryConsume(null, {
              type: 'info',
              content: '当前卡片状态已变更，请查看最新卡片',
            });
            break;
          }

          const rawFormFollowup =
            typeof formValues.followup_reply === 'string' ? formValues.followup_reply.trim() : '';
          const originalFollowup = String(caseData.triage?.suggested_followup_reply ?? '');
          let followupText = rawFormFollowup || originalFollowup;
          if (originalFollowup.length > 900 && rawFormFollowup) {
            followupText = `${originalFollowup}\n\n补充说明：${rawFormFollowup}`;
          }

          let clipboardOk = false;
          try {
            await this.writeClipboard(followupText);
            clipboardOk = true;
          } catch (clipErr) {
            this.logger.warn?.(
              `[Orchestrator] writeClipboard followup failed for ${caseId}:`,
              clipErr?.message || clipErr
            );
          }
          await this._sendPlainTextToOwner(
            followupText,
            `copy-followup-${caseId}-${Date.now()}`
          );

          const updatedTriage = {
            ...(caseData.triage || {}),
            suggested_followup_reply: followupText,
          };
          const current = this.db.updateCase(caseId, {
            triage_json: updatedTriage,
            payload: {
              ...payload,
              lastCopiedFollowup: followupText,
              copiedFollowupAt: Date.now(),
            },
          });
          this.db.appendAudit(caseId, 'followup_copied', {
            length: followupText.length,
            clipboardOk,
          });

          const pendingFollowupsCount = Array.isArray(current.payload?.queuedQuotedReplies)
            ? current.payload.queuedQuotedReplies.length
            : 0;
          await this._sendOrPatchCaseCard(
            current,
            buildClarifyCard({
              caseId,
              summary: updatedTriage.summary || '',
              missingInfo: updatedTriage.missing_info || [],
              suggestedFollowup: followupText,
              copiedToClipboard: true,
              sourceAppLink,
              sourceLabel: formatCaseSourceLabel(current, this.config.ownerOpenId),
              pendingFollowupsCount,
            }),
            {
              syncContext,
              toast: clipboardOk
                ? { type: 'success', content: '已写入剪贴板并发送纯文本，发给同事后引用本卡回复即可续接' }
                : { type: 'warning', content: '剪贴板写入失败，已发送纯文本供复制' },
            }
          );
          break;
        }

        case CARD_ACTIONS.SEND_PLAIN_TEXT_REPLY: {
          const mode = actionValue.mode === 'followup' ? 'followup' : 'reply';
          const textToSend =
            mode === 'followup'
              ? String(
                  payload.lastCopiedFollowup || caseData.triage?.suggested_followup_reply || ''
                ).trim()
              : String(
                  payload.lastCopiedReply || caseData.analysis?.external_reply_draft || ''
                ).trim();

          if (!textToSend) {
            syncContext?.tryConsume(null, { type: 'warning', content: '暂无可发送的草稿内容' });
            break;
          }
          await this._sendPlainTextToOwner(textToSend, `plain-${mode}-${caseId}-${Date.now()}`);
          this.db.appendAudit(caseId, 'plain_text_sent', { mode, length: textToSend.length });
          syncContext?.tryConsume(null, {
            type: 'success',
            content: '已发送纯文本到私聊，长按即可复制',
          });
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
              sourceLabel: formatCaseSourceLabel(updated, this.config.ownerOpenId),
            }),
            { syncContext }
          );

          await this._triageAndRoute(updated);
          break;
        }

        case CARD_ACTIONS.CONFIRM_CREATE_TASK: {
          const { ok, caseData: creatingCase } = this.db.transitionCase(
            caseId,
            [CASE_STATES.PENDING_TASK_CONFIRM],
            { state: CASE_STATES.ENRICHING }
          );
          if (!ok) break;

          await this._sendOrPatchCaseCard(
            creatingCase,
            buildProgressCard({
              title: '正在创建飞书任务',
              stageText: '⏳ 正在提交飞书待办任务...',
              caseId,
              sourceLabel: formatCaseSourceLabel(creatingCase, this.config.ownerOpenId),
            }),
            { syncContext }
          );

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
          if (taskGuid) detailParts.push(`**任务编号**：\`${taskGuid}\``);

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
              primaryActionUrl: taskUrl,
              primaryActionText: taskUrl ? '查看飞书任务' : '',
              sourceAppLink,
              sourceLabel: formatCaseSourceLabel(current, this.config.ownerOpenId),
            }),
            { allowTerminal: true, toast: { type: 'success', content: '飞书任务已创建' } }
          );
          break;
        }

        default:
          this.logger.warn?.(`[Orchestrator] Unknown card action: ${action}`);
          syncContext?.tryConsume(null, { type: 'warning', content: '暂不支持该卡片操作' });
      }
    } catch (err) {
      const latest = this.db.getCase(caseId) || caseData;
      if (
        err?.isCancelled ||
        latest.state === CASE_STATES.IGNORED ||
        (action === CARD_ACTIONS.REANALYZE && latest.state === CASE_STATES.PENDING_REPLY_REVIEW)
      ) {
        return latest;
      }
      this.logger.error?.(
        `[Orchestrator] card_action ${action} failed for case ${caseId}:`,
        err?.message || err
      );
      this.db.updateCase(caseId, { state: CASE_STATES.ERROR });
      this.db.appendAudit(caseId, 'action_error', {
        action,
        message: err?.message || String(err),
      });
      const canOfferHandoff = this._canOfferHandoffForCase(latest);
      await this._sendOrPatchCaseCard(
        latest,
        buildErrorCard({
          caseId,
          title: '操作执行失败',
          errorMessage: formatUserError(err, { allowIdeHandoff: canOfferHandoff }),
          sourceAppLink,
          sourceLabel: formatCaseSourceLabel(latest, this.config.ownerOpenId),
          showHandoffButton: canOfferHandoff,
        }),
        { syncContext, toast: { type: 'error', content: '操作未能完成，请查看卡片说明' } }
      );
    } finally {
      this._activeCaseActions.delete(caseId);
      if (this._activeCasePromises.get(caseId) === activePromise) {
        this._activeCasePromises.delete(caseId);
      }
      releaseActivePromise();
    }

    if (this._pendingSelectRepo.has(caseId)) {
      const nextSelectEvent = this._pendingSelectRepo.get(caseId);
      this._pendingSelectRepo.delete(caseId);
      this._pendingBranchOrSubmit.delete(caseId);
      const latestCase = this.db.getCase(caseId);
      if (
        latestCase &&
        !TERMINAL_CASE_STATES.has(latestCase.state) &&
        (latestCase.state === CASE_STATES.PENDING_APPROVAL ||
          latestCase.state === CASE_STATES.PENDING_REPO_SELECT)
      ) {
        return await this._handleCardActionInternal(nextSelectEvent, { _fromQueue: true });
      }
    }

    if (this._pendingBranchOrSubmit.has(caseId)) {
      const nextFollowupEvent = this._pendingBranchOrSubmit.get(caseId);
      this._pendingBranchOrSubmit.delete(caseId);
      const latestCase = this.db.getCase(caseId);
      if (
        latestCase &&
        !TERMINAL_CASE_STATES.has(latestCase.state) &&
        (latestCase.state === CASE_STATES.PENDING_APPROVAL ||
          latestCase.state === CASE_STATES.PENDING_REPO_SELECT)
      ) {
        return await this._handleCardActionInternal(nextFollowupEvent, { _fromQueue: true });
      }
    }

    return this.db.getCase(caseId);
  }

  async _renderCaseCardForState(caseData, { syncContext = null, toast = null } = {}) {
    if (!caseData) return null;
    const caseId = caseData.case_id;
    const payload = caseData.payload || {};
    const enriched = payload.enriched || {};
    const sourceAppLink = caseData.source_app_link || enriched.sourceAppLink || '';
    const sourceLabel = formatCaseSourceLabel(caseData, this.config.ownerOpenId);

    switch (caseData.state) {
      case CASE_STATES.PENDING_TARGET_PICK:
        return await this._sendOrPatchCaseCard(
          caseData,
          buildTargetPickerCard({
            caseId,
            query: payload.lookupQuery?.targetQuery || '',
            candidates: payload.lookupCandidates || [],
          }),
          { syncContext, toast }
        );
      case CASE_STATES.PENDING_CLARIFY:
        return await this._sendOrPatchCaseCard(
          caseData,
          buildClarifyCard({
            caseId,
            summary: caseData.triage?.summary || payload.demand?.demand_summary || '',
            missingInfo: caseData.triage?.missing_info || [],
            suggestedFollowup: caseData.triage?.suggested_followup_reply || '',
            sourceAppLink,
            sourceLabel,
            pendingFollowupsCount: Array.isArray(payload.queuedQuotedReplies)
              ? payload.queuedQuotedReplies.length
              : 0,
          }),
          { syncContext, toast }
        );
      case CASE_STATES.PENDING_TASK_CONFIRM:
        return await this._sendOrPatchCaseCard(
          caseData,
          buildTaskPreviewCard({
            caseId,
            taskDraft: caseData.triage?.task_draft || {},
            sourceAppLink,
            sourceLabel,
            pendingFollowupsCount: Array.isArray(payload.queuedQuotedReplies)
              ? payload.queuedQuotedReplies.length
              : 0,
          }),
          { syncContext, toast }
        );
      case CASE_STATES.WAITING_MORE:
        return await this._sendOrPatchCaseCard(
          caseData,
          buildWaitingMoreCard({
            caseId,
            summary: caseData.triage?.summary || '',
            sourceAppLink,
            sourceLabel,
          }),
          { syncContext, toast }
        );
      case CASE_STATES.PENDING_REPLY_REVIEW: {
        const repos = Array.isArray(this.config.repos) ? this.config.repos : [];
        const repoObj = repos.find((r) => r.id === (caseData.repo_id || payload.selectedRepoId));
        const repoLabel =
          repoObj?.label || caseData.repo_id || payload.selectedRepoId || '未知仓库';
        const analysis = caseData.analysis || {};
        const pendingFollowupsCount = Array.isArray(payload.queuedQuotedReplies)
          ? payload.queuedQuotedReplies.length
          : 0;
        return await this._sendOrPatchCaseCard(
          caseData,
          buildReplyReviewCard({
            caseId,
            repoLabel,
            branchLabel: payload.selectedBranch?.displayName || '',
            commitSha: payload.selectedBranch?.shortSha || '',
            internalAnalysis: String(analysis.internal_analysis || ''),
            evidenceFiles: analysis.evidence_files || [],
            externalReplyDraft: analysis.external_reply_draft || '',
            sourceAppLink,
            sourceLabel,
            confidence: analysis.confidence || '',
            checkedMacros: Array.isArray(analysis.checked_macros) ? analysis.checked_macros : [],
            needsMoreInfo: Boolean(analysis.needs_more_info),
            followupQuestions: Array.isArray(analysis.followup_questions)
              ? analysis.followup_questions
              : [],
            showHandoffButton: repoObj ? Boolean(getSourceAdapter(repoObj).supportsIdeHandoff) : true,
            pendingFollowupsCount,
          }),
          { syncContext, toast }
        );
      }
      case CASE_STATES.ERROR:
        return await this._sendOrPatchCaseCard(
          caseData,
          buildErrorCard({
            caseId,
            title: '处理待重试',
            errorMessage: '已恢复该记录，点击「重试分析」即可继续。',
            sourceAppLink,
            sourceLabel,
            showHandoffButton: this._canOfferHandoffForCase(caseData),
          }),
          { syncContext, toast }
        );
      default:
        return await this._renderPlatformBranchApprovalCard(caseData, { syncContext, toast });
    }
  }

  async checkAuthStatus({ alertOnFailure = true } = {}) {
    let res = await this._runUat(() => this.larkCli.authStatus());
    let data = res?.data || {};
    let identities = data.identities || {};
    let user = identities.user || {};
    let bot = identities.bot || {};

    // When lark-cli auto-refreshes an expired 2h access token on --verify, the first call can
    // succeed ("server verification succeeded after refresh") while still reporting
    // user.status === 'needs_refresh'. Re-query once and judge by the second result.
    if (res?.ok && user.status === 'needs_refresh' && user.available !== false) {
      try {
        res = await this._runUat(() => this.larkCli.authStatus());
      } catch (err) {
        res = { ok: false, error: err };
      }
      data = res?.data || {};
      identities = data.identities || {};
      user = identities.user || {};
      bot = identities.bot || {};
    }

    const userStatusOk =
      !user.status ||
      user.status === 'ready' ||
      (user.status === 'needs_refresh' && user.verified === true);

    let reason = '';
    if (!res?.ok) {
      reason = res?.error?.message || res?.stderr || '授权检测命令执行失败';
    } else if (!bot.available || bot.verified === false || (bot.status && bot.status !== 'ready')) {
      reason = bot.message || '飞书机器人授权不可用或未验证';
    } else if (!user.available || user.verified === false || !userStatusOk) {
      reason = user.message || '个人飞书授权不可用或未验证';
    } else if (
      user.tokenStatus &&
      user.tokenStatus !== 'valid' &&
      user.tokenStatus !== 'needs_refresh'
    ) {
      reason = `个人飞书授权状态异常（${user.tokenStatus}）`;
    } else if (user.refreshExpiresAt) {
      const refreshMs = Date.parse(user.refreshExpiresAt);
      if (Number.isFinite(refreshMs) && refreshMs - Date.now() < REFRESH_EXPIRY_WARN_MS) {
        reason = `个人飞书刷新令牌即将过期（${user.refreshExpiresAt}）`;
      }
    }

    const ok = reason === '';
    if (ok) {
      this._lastAuthAlertAt = 0;
    } else if (alertOnFailure && Date.now() - this._lastAuthAlertAt >= AUTH_ALERT_COOLDOWN_MS) {
      this._lastAuthAlertAt = Date.now();
      const alertCard = ensureCardWithinSizeLimit(buildAuthAlertCard({ message: reason }));
      const existingAlertMsgId = this.db.getKv?.(AUTH_ALERT_CARD_KV_KEY) || '';
      let patchedExisting = false;
      if (existingAlertMsgId) {
        const patchRes = await this.larkCli.patchInteractiveCard({
          messageId: existingAlertMsgId,
          card: alertCard,
        });
        patchedExisting = Boolean(patchRes?.ok);
      }
      if (!patchedExisting) {
        const sent = await this._sendCardToOwner(alertCard);
        if (sent?.messageId) {
          this.db.setKv?.(AUTH_ALERT_CARD_KV_KEY, sent.messageId);
        }
      }
    }

    return { ok, reason, user, bot, raw: res };
  }
}
