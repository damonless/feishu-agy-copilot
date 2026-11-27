import fs from 'node:fs';
import { extractAttachmentPreviews } from './attachments.mjs';
import {
  buildSourceAppLink,
  chunkArray,
  collectResourcesFromMessage,
  extractFeishuDocUrls,
  extractFeishuSheetOrBaseUrls,
  extractFeishuUnsupportedCloudUrls,
  hasFeishuCloudLink,
  getCreateTimeMs,
  getMessagePosition,
  getMsgId,
  getMsgType,
  getSenderId,
  mergeEnrichedMessage,
  sortMessagesChronologically,
} from './enricher.mjs';

const MEDIA_MESSAGE_TYPES = new Set([
  'image',
  'file',
  'audio',
  'video',
  'media',
  'post',
  'merge_forward',
]);

const DEFAULT_MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

function makeRunUat(uatQueue) {
  return (fn) => (uatQueue && typeof uatQueue.run === 'function' ? uatQueue.run(fn) : fn());
}

function normalizeRepoMatchKey(str) {
  return String(str ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
}

export function matchRepoToken(token, repos = []) {
  const q = typeof token === 'string' ? token.trim().toLowerCase() : '';
  if (!q || !Array.isArray(repos) || repos.length === 0) {
    return null;
  }

  // 1. Exact case-insensitive match on id or label
  const exact = repos.filter((r) => {
    const id = String(r?.id ?? '').trim().toLowerCase();
    const label = String(r?.label ?? '').trim().toLowerCase();
    return id === q || label === q;
  });
  if (exact.length === 1) return exact[0];

  // 2. Normalized alphanumeric exact match (e.g. "ups13k" -> "UPS1-3K")
  const normQ = normalizeRepoMatchKey(q);
  if (normQ.length >= 2) {
    const normExact = repos.filter((r) => {
      const id = normalizeRepoMatchKey(r?.id);
      const label = normalizeRepoMatchKey(r?.label);
      return id === normQ || label === normQ;
    });
    if (normExact.length === 1) return normExact[0];
  }

  // 3. Unique prefix match (token >= 2 chars)
  if (q.length >= 2) {
    const prefix = repos.filter((r) => {
      const id = String(r?.id ?? '').trim().toLowerCase();
      const label = String(r?.label ?? '').trim().toLowerCase();
      return id.startsWith(q) || label.startsWith(q);
    });
    if (prefix.length === 1) return prefix[0];
  }

  // 4. Unique substring match (token >= 3 chars, e.g. "3ku" -> "INV3KU")
  if (q.length >= 3) {
    const sub = repos.filter((r) => {
      const id = String(r?.id ?? '').trim().toLowerCase();
      const label = String(r?.label ?? '').trim().toLowerCase();
      return id.includes(q) || label.includes(q);
    });
    if (sub.length === 1) return sub[0];
  }

  return null;
}

export function parseLookupBody(rawBody) {
  const empty = { isLookup: false, targetQuery: '', focusHint: '', explicitGroup: false };
  if (typeof rawBody !== 'string') return empty;
  let body = rawBody.trim();
  if (body.startsWith('@') || body.startsWith('＠')) {
    body = body.slice(1).trim();
  }
  if (!body) return empty;

  let explicitGroup = false;
  if (body.startsWith('群:') || body.startsWith('群：')) {
    explicitGroup = true;
    body = body.slice(2).trim();
  }
  if (!body) return empty;

  const match = body.match(/^(\S+)(?:\s+([\s\S]+))?$/);
  if (!match) return empty;

  const targetQuery = match[1];
  const focusHint = (match[2] || '').trim();
  if (
    targetQuery.length < 1 ||
    targetQuery.length > 25 ||
    /https?:\/\//i.test(targetQuery) ||
    /[\r\n]/.test(targetQuery)
  ) {
    return empty;
  }

  return {
    isLookup: true,
    targetQuery,
    focusHint,
    explicitGroup,
  };
}

export function parseLookupQuery(rawText) {
  const empty = { isLookup: false, targetQuery: '', focusHint: '', explicitGroup: false };
  if (typeof rawText !== 'string') return empty;
  let trimmed = rawText.trim();
  if (trimmed.startsWith('@') || trimmed.startsWith('＠')) {
    trimmed = trimmed.slice(1).trim();
  }
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    /https?:\/\//i.test(trimmed) ||
    /[\r\n]/.test(trimmed) ||
    trimmed.length > 30
  ) {
    return empty;
  }

  let explicitGroup = false;
  let body = trimmed;
  if (body.startsWith('群:') || body.startsWith('群：')) {
    explicitGroup = true;
    body = body.slice(2).trim();
  }
  if (!body) return empty;

  const match = body.match(/^(\S+)(?:\s+([\s\S]+))?$/);
  if (!match) return empty;

  const targetQuery = match[1];
  const focusHint = (match[2] || '').trim();
  if (targetQuery.length < 1 || targetQuery.length > 20) {
    return empty;
  }

  return {
    isLookup: true,
    targetQuery,
    focusHint,
    explicitGroup,
  };
}

function splitLeadingRepoAndRest(body, repos) {
  const m = body.match(/^(\S+)(?:\s+([\s\S]+))?$/);
  const firstToken = m ? m[1] : body;
  const rest = m ? (m[2] || '').trim() : '';
  const directMatch = matchRepoToken(firstToken, repos);
  if (directMatch) {
    return { repo: directMatch, rest };
  }
  const colonMatch = body.match(/^([^\s:：]+)\s*[:：]\s*([\s\S]*)$/);
  if (colonMatch) {
    const colonRepo = matchRepoToken(colonMatch[1], repos);
    if (colonRepo) {
      return { repo: colonRepo, rest: (colonMatch[2] || '').trim() };
    }
  }
  return { repo: null, rest: '' };
}

function isPureSymbolOrPunctuation(text) {
  return typeof text === 'string' && text.length >= 2 && !/[\p{L}\p{N}]/u.test(text);
}

export function parseDmCommand(rawText, repos = []) {
  if (typeof rawText !== 'string') {
    return { kind: 'empty' };
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { kind: 'empty' };
  }

  // 1. Slash commands: /status, /repos, /auth, /help, /new (plus /clear, /reset aliases; supports fullwidth ／)
  const slashMatch = trimmed.match(/^[/／](status|repos|auth|help|new|clear|reset)(?:\s|$)/i);
  if (slashMatch) {
    const rawCmd = slashMatch[1].toLowerCase();
    const normalizedCmd = rawCmd === 'clear' || rawCmd === 'reset' ? 'new' : rawCmd;
    return { kind: 'slash', command: `/${normalizedCmd}` };
  }
  // Unknown slash command guard: single leading slash command like "/foo" (excluding paths like "/usr/bin/foo")
  const unknownSlashMatch = trimmed.match(/^[/／]([A-Za-z][A-Za-z0-9_-]{0,24})(?:\s|$)/);
  if (unknownSlashMatch && !/^[/／][^/\s]+\//.test(trimmed)) {
    return { kind: 'unknown_slash', command: `/${unknownSlashMatch[1].toLowerCase()}` };
  }

  // Anti-false-trigger guard: pure symbol/punctuation strings of length >= 2
  // (e.g. "!!!", "！！", "~~~", "～～", "###", "@@@", "!?") fall through to direct_chat;
  // only a single bare symbol (@/＠/#/＃/!/！/~/～) opens a quick-action panel.
  const firstChar = trimmed[0];
  if (!isPureSymbolOrPunctuation(trimmed)) {
    // 2. @ / ＠ colleague or group lookup
    if (firstChar === '@' || firstChar === '＠') {
      const body = trimmed.slice(1).trim();
      if (!body) {
        return { kind: 'lookup_panel' };
      }
      const parsed = parseLookupBody(body);
      if (!parsed.isLookup) {
        return {
          kind: 'lookup_panel',
          notice: '⚠️ 未能解析查找对象，请在下方输入同事姓名或群名称（如 `张三` 或 `群:技术支持群`）。',
        };
      }
      return { kind: 'lookup', query: parsed, rawBody: body };
    }

    // 3. # / ＃ Code QA shortcut
    // Anti-false-trigger guard: Markdown level-2+ headings (## / ### / ＃＃),
    // multi-line ATX H1 headings ("# Title\n..." with whitespace right after #),
    // and multi-line # notes without a leading repo match fall through to
    // media_triage / direct_chat instead of triggering code_qa_auto / code_qa_direct.
    const isMultiline = /[\r\n]/.test(trimmed);
    if (
      (firstChar === '#' || firstChar === '＃') &&
      !/^[#＃]{2,}/.test(trimmed) &&
      !(isMultiline && /^[#＃][ \t\r\n]/.test(trimmed))
    ) {
      const body = trimmed.slice(1).trim();
      if (!body) {
        return { kind: 'code_qa_panel' };
      }
      const { repo: matchedRepo, rest } = splitLeadingRepoAndRest(body, repos);
      if (matchedRepo && rest) {
        return { kind: 'code_qa_direct', repo: matchedRepo, question: rest };
      }
      if (matchedRepo && !rest) {
        return { kind: 'code_qa_panel', preselectedRepoId: matchedRepo.id };
      }
      if (!isMultiline) {
        return { kind: 'code_qa_auto', question: body };
      }
    }

    // 4. ! / ！ One-line task creation
    if (firstChar === '!' || firstChar === '！') {
      const body = trimmed.slice(1).trim();
      if (!body) {
        return { kind: 'task_panel' };
      }
      return { kind: 'task_quick', text: body };
    }

    // 5. ~ / ～ Direct IDE Deep Handoff
    if (firstChar === '~' || firstChar === '～') {
      const body = trimmed.slice(1).trim();
      if (!body) {
        return { kind: 'handoff_panel' };
      }
      const { repo: matchedRepo, rest } = splitLeadingRepoAndRest(body, repos);
      if (matchedRepo && rest) {
        return { kind: 'handoff_direct', repo: matchedRepo, question: rest };
      }
      if (matchedRepo && !rest) {
        return { kind: 'handoff_panel', preselectedRepoId: matchedRepo.id };
      }
      return { kind: 'handoff_panel', prefilledQuestion: body };
    }
  }

  // 6. Media/Link Boundary: unprefixed text containing Feishu cloud doc/wiki/sheet/base/slides/drive links -> triage pipeline
  if (
    hasFeishuCloudLink(trimmed) ||
    extractFeishuDocUrls(trimmed).length > 0 ||
    extractFeishuSheetOrBaseUrls(trimmed).length > 0
  ) {
    return { kind: 'media_triage', text: trimmed };
  }

  // 7. Default: Direct chat with Joey
  return { kind: 'direct_chat', text: trimmed };
}

function unwrapUsers(res) {
  const payload = res?.data?.data ?? res?.data ?? {};
  const list = Array.isArray(payload.users)
    ? payload.users
    : Array.isArray(payload.items)
      ? payload.items
      : [];
  return list.filter((u) => u && typeof u.open_id === 'string' && u.open_id.trim());
}

function unwrapChats(res) {
  const payload = res?.data?.data ?? res?.data ?? {};
  const list = Array.isArray(payload.items)
    ? payload.items
    : Array.isArray(payload.chats)
      ? payload.chats
      : [];
  return list.filter(
    (c) =>
      c &&
      typeof c.chat_id === 'string' &&
      c.chat_id.trim() &&
      (c.chat_status === 'normal' || !c.chat_status)
  );
}

function mapUserCandidate(u, fallbackLabel) {
  return {
    kind: 'p2p',
    chatId: typeof u.p2p_chat_id === 'string' ? u.p2p_chat_id.trim() : '',
    userId: u.open_id.trim(),
    label: u.localized_name || u.name || fallbackLabel,
    department: u.department || '',
    email: u.enterprise_email || u.email || '',
  };
}

function mapChatCandidate(c, fallbackLabel) {
  return {
    kind: 'group',
    chatId: c.chat_id.trim(),
    label: c.name || fallbackLabel,
    description: c.description || '',
  };
}

export function rankLookupCandidates(candidates = [], recentContacts = []) {
  const list = Array.isArray(candidates) ? [...candidates] : [];
  if (list.length <= 1) return list;

  const recentRank = new Map();
  if (Array.isArray(recentContacts)) {
    recentContacts.forEach((rc, idx) => {
      if (!rc) return;
      const score = recentContacts.length - idx;
      if (rc.chatId && !recentRank.has(`chat:${rc.chatId}`)) {
        recentRank.set(`chat:${rc.chatId}`, score);
      }
      if (rc.userId && !recentRank.has(`user:${rc.userId}`)) {
        recentRank.set(`user:${rc.userId}`, score);
      }
    });
  }

  return list
    .map((candidate, idx) => {
      const selectable = candidate.kind === 'group' || Boolean(candidate.chatId);
      const rcScore =
        (candidate.chatId && recentRank.get(`chat:${candidate.chatId}`)) ||
        (candidate.userId && recentRank.get(`user:${candidate.userId}`)) ||
        0;
      return { candidate, idx, selectable, rcScore };
    })
    .sort((a, b) => {
      if (a.selectable !== b.selectable) return a.selectable ? -1 : 1;
      if (b.rcScore !== a.rcScore) return b.rcScore - a.rcScore;
      return a.idx - b.idx;
    })
    .map((entry) => entry.candidate);
}

export async function resolveLookupTarget({
  targetQuery,
  explicitGroup = false,
  larkCli,
  uatQueue,
  recentContacts = [],
} = {}) {
  const query = String(targetQuery ?? '').trim();
  if (!query) return { status: 'not_found' };

  const runUat = makeRunUat(uatQueue);

  if (!explicitGroup && larkCli?.searchUsers) {
    let userRes = await runUat(() =>
      larkCli.searchUsers({ query, hasChatted: true, pageSize: 10 })
    );
    if (!userRes?.ok) {
      return { status: 'error', error: userRes?.error || { message: 'searchUsers failed' } };
    }
    let users = unwrapUsers(userRes);

    if (users.length === 0) {
      userRes = await runUat(() =>
        larkCli.searchUsers({ query, hasChatted: false, pageSize: 10 })
      );
      if (!userRes?.ok) {
        return { status: 'error', error: userRes?.error || { message: 'searchUsers failed' } };
      }
      users = unwrapUsers(userRes);
    }

    if (users.length === 1) {
      const target = mapUserCandidate(users[0], query);
      if (target.chatId) {
        return { status: 'resolved', target };
      }
      // Automatic group fallback when the colleague has no direct p2p chat record
      if (larkCli?.searchChats) {
        const chatRes = await runUat(() =>
          larkCli.searchChats({
            query,
            disableSearchByUser: true,
            searchTypes: 'private,public_joined,external',
            pageSize: 10,
          })
        );
        if (chatRes?.ok) {
          const chats = unwrapChats(chatRes);
          if (chats.length === 1) {
            return {
              status: 'resolved',
              target: mapChatCandidate(chats[0], query),
              fallbackFromNoP2p: true,
              noP2pUser: target,
            };
          }
          if (chats.length > 1) {
            const rankedChats = rankLookupCandidates(
              chats.map((c) => mapChatCandidate(c, query)),
              recentContacts
            );
            return {
              status: 'ambiguous',
              targetKind: 'group',
              candidates: rankedChats.slice(0, 8),
              fallbackFromNoP2p: true,
              noP2pUser: target,
            };
          }
        }
      }
      return { status: 'no_p2p', target };
    }

    if (users.length > 1) {
      const rankedUsers = rankLookupCandidates(
        users.map((u) => mapUserCandidate(u, query)),
        recentContacts
      );
      return {
        status: 'ambiguous',
        targetKind: 'p2p',
        candidates: rankedUsers.slice(0, 8),
      };
    }
  }

  if (larkCli?.searchChats) {
    const chatRes = await runUat(() =>
      larkCli.searchChats({
        query,
        disableSearchByUser: true,
        searchTypes: 'private,public_joined,external',
        pageSize: 10,
      })
    );
    if (!chatRes?.ok) {
      return { status: 'error', error: chatRes?.error || { message: 'searchChats failed' } };
    }
    const chats = unwrapChats(chatRes);
    if (chats.length === 1) {
      return { status: 'resolved', target: mapChatCandidate(chats[0], query) };
    }
    if (chats.length > 1) {
      const rankedChats = rankLookupCandidates(
        chats.map((c) => mapChatCandidate(c, query)),
        recentContacts
      );
      return {
        status: 'ambiguous',
        targetKind: 'group',
        candidates: rankedChats.slice(0, 8),
      };
    }
  }

  return { status: 'not_found' };
}

export async function fetchReverseTimelinePage({
  chatId,
  pageToken,
  pageSize = 25,
  larkCli,
  uatQueue,
} = {}) {
  const runUat = makeRunUat(uatQueue);
  const res = await runUat(() =>
    larkCli.listChatMessages({
      chatId,
      pageSize,
      pageToken,
      noReactions: true,
      as: 'user',
    })
  );

  if (!res?.ok) {
    return {
      ok: false,
      messages: [],
      hasMore: false,
      pageToken: '',
      error: res?.error || { message: res?.stderr || 'listChatMessages failed' },
    };
  }

  const payload = res.data?.data ?? res.data ?? {};
  const rawList = Array.isArray(payload.messages)
    ? payload.messages
    : Array.isArray(payload.items)
      ? payload.items
      : [];
  const messages = rawList.filter((m) => m && !m.deleted);

  return {
    ok: true,
    messages,
    hasMore: Boolean(payload.has_more),
    pageToken: typeof payload.page_token === 'string' ? payload.page_token : '',
    error: null,
  };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatMessageTimestamp(msg) {
  const raw = msg?.create_time ?? msg?.timestamp;
  if (typeof raw === 'string' && raw.trim() && !/^\d{10,}$/.test(raw.trim())) {
    return raw.trim();
  }
  const ms = getCreateTimeMs(msg);
  if (!ms) return '未知时间';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatTimelineForPrompt(messages, ownerOpenId, { sourceOrder = 'desc' } = {}) {
  const list = Array.isArray(messages) ? messages.filter(Boolean) : [];
  const sortedMessages = sortMessagesChronologically(list, { sourceOrder });

  const lines = [];
  for (const msg of sortedMessages) {
    const id = getMsgId(msg) || 'unknown';
    const ts = formatMessageTimestamp(msg);
    const senderId = getSenderId(msg);
    const role = ownerOpenId && senderId === ownerOpenId ? '我' : '同事';
    const name = msg?.sender?.name || msg?.sender_name || senderId || '未知';
    const rawContent = typeof msg?.content === 'string' ? msg.content.trim() : '';
    const content = rawContent || `[${getMsgType(msg)}]`;
    lines.push(`[id:${id}][${ts}][${role}:${name}] ${content}`);
  }

  let timeRangeLabel = '';
  if (sortedMessages.length === 1) {
    timeRangeLabel = formatMessageTimestamp(sortedMessages[0]);
  } else if (sortedMessages.length > 1) {
    const startTs = formatMessageTimestamp(sortedMessages[0]);
    const endTs = formatMessageTimestamp(sortedMessages[sortedMessages.length - 1]);
    timeRangeLabel = startTs === endTs ? startTs : `${startTs} ~ ${endTs}`;
  }

  return {
    timelineText: lines.join('\n'),
    timeRangeLabel,
    sortedMessages,
  };
}

export function selectWindowMessages(
  timelineMessages,
  startMessageId,
  endMessageId,
  { sourceOrder = 'auto' } = {}
) {
  const list = Array.isArray(timelineMessages) ? timelineMessages.filter(Boolean) : [];
  if (list.length === 0) return [];

  const sorted = sortMessagesChronologically(list, { sourceOrder });
  const startIdx = startMessageId
    ? sorted.findIndex((m) => getMsgId(m) === startMessageId)
    : -1;
  const endIdx = endMessageId
    ? sorted.findIndex((m) => getMsgId(m) === endMessageId)
    : -1;

  if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
    return sorted.slice(startIdx, endIdx + 1);
  }
  if (startIdx !== -1) {
    return sorted.slice(startIdx);
  }
  if (endIdx !== -1) {
    return sorted.slice(Math.max(0, endIdx - 9), endIdx + 1);
  }
  return sorted.slice(-10);
}

function hasOnlyOversizedResources(msg, maxAttachmentBytes) {
  if (!Array.isArray(msg?.resources) || msg.resources.length === 0) return false;
  return msg.resources.every(
    (r) => typeof r?.size_bytes === 'number' && r.size_bytes > maxAttachmentBytes
  );
}

export async function materializeSelectedWindow({
  selectedMessages,
  target,
  larkCli,
  uatQueue,
  resourceDir,
  maxAttachmentBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
} = {}) {
  const msgs = Array.isArray(selectedMessages) ? selectedMessages.filter(Boolean) : [];
  if (msgs.length === 0) {
    return {
      combinedText: '',
      attachments: [],
      attachmentPreviews: [],
      docExcerpts: [],
      sourceAppLink: buildSourceAppLink({
        chatId: target?.chatId,
        chatType: target?.kind === 'p2p' ? 'p2p' : 'group',
        senderOpenId: target?.userId,
      }),
      rawMessages: [],
      warnings: [],
    };
  }

  const runUat = makeRunUat(uatQueue);

  if (resourceDir && larkCli?.mgetMessages) {
    try {
      fs.mkdirSync(resourceDir, { recursive: true });
    } catch {
      // Ignore if directory cannot be created
    }
  }

  const enrichedById = new Map();
  const attachmentMap = new Map();
  const mediaIds = [];
  const warnings = [];

  for (const msg of msgs) {
    collectResourcesFromMessage(msg, resourceDir, attachmentMap);
    const id = getMsgId(msg);
    if (!id) continue;
    const msgType = getMsgType(msg);
    if (MEDIA_MESSAGE_TYPES.has(msgType)) {
      if (hasOnlyOversizedResources(msg, maxAttachmentBytes)) {
        continue;
      }
      mediaIds.push(id);
    }
  }

  if (mediaIds.length > 0 && larkCli?.mgetMessages) {
    for (const chunk of chunkArray(mediaIds, 50)) {
      try {
        const res = await runUat(() =>
          larkCli.mgetMessages({
            messageIds: chunk,
            as: 'user',
            downloadResources: true,
            cwd: resourceDir,
          })
        );
        if (res?.ok) {
          const payload = res.data?.data ?? res.data ?? {};
          const fetchedList = Array.isArray(payload.messages) ? payload.messages : [];
          for (const fetched of fetchedList) {
            const fid = getMsgId(fetched);
            if (fid) enrichedById.set(fid, fetched);
            collectResourcesFromMessage(fetched, resourceDir, attachmentMap);
          }
        }
      } catch {
        // Non-fatal download fallback
      }
    }
  }

  const merged = msgs.map((m) => mergeEnrichedMessage(m, enrichedById.get(getMsgId(m))));
  const mergedMessages = sortMessagesChronologically(merged, { sourceOrder: 'auto' });

  const combinedText = mergedMessages
    .map((m) => {
      const content = typeof m?.content === 'string' ? m.content.trim() : '';
      return content || `[${getMsgType(m)}]`;
    })
    .filter(Boolean)
    .join('\n\n');

  const sheetOrBaseUrls = extractFeishuSheetOrBaseUrls(combinedText);
  for (const url of sheetOrBaseUrls) {
    warnings.push(`检测到飞书表格/多维表格链接（暂不支持自动读取，建议截图或导出为 .xlsx/.csv 发送）：${url}`);
  }
  const unsupportedCloudUrls = extractFeishuUnsupportedCloudUrls(combinedText);
  for (const url of unsupportedCloudUrls) {
    warnings.push(`检测到飞书云盘/幻灯片/思维笔记链接（暂不支持自动读取，建议截图或粘贴正文）：${url}`);
  }

  const docUrls = extractFeishuDocUrls(combinedText).slice(0, 2);
  const docExcerpts = [];
  for (const url of docUrls) {
    if (!larkCli?.fetchDoc) break;
    try {
      const docRes = await runUat(() => larkCli.fetchDoc({ url }));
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
      // Doc fetch failure is non-fatal
    }
  }

  const attachments = Array.from(attachmentMap.values());
  const { previews: attachmentPreviews, warnings: attWarnings } = extractAttachmentPreviews(
    attachments,
    { maxBytes: maxAttachmentBytes }
  );
  warnings.push(...attWarnings);

  const newestAppLink = [...mergedMessages]
    .reverse()
    .map((m) => m?.message_app_link)
    .find((link) => typeof link === 'string' && link.trim());

  const sourceAppLink = buildSourceAppLink({
    chatId: target?.chatId,
    chatType: target?.kind === 'p2p' ? 'p2p' : 'group',
    senderOpenId: target?.userId,
    messageAppLink: newestAppLink,
  });

  return {
    combinedText,
    attachments,
    attachmentPreviews,
    docExcerpts,
    sourceAppLink,
    rawMessages: mergedMessages,
    warnings,
  };
}
