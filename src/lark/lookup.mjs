import fs from 'node:fs';
import { extractAttachmentPreviews } from './attachments.mjs';
import {
  buildSourceAppLink,
  chunkArray,
  collectResourcesFromMessage,
  extractFeishuDocUrls,
  extractFeishuSheetOrBaseUrls,
  getCreateTimeMs,
  getMsgId,
  getMsgType,
  getSenderId,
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

export function parseLookupQuery(rawText) {
  const empty = { isLookup: false, targetQuery: '', focusHint: '', explicitGroup: false };
  if (typeof rawText !== 'string') return empty;
  const trimmed = rawText.trim();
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

export async function resolveLookupTarget({
  targetQuery,
  explicitGroup = false,
  larkCli,
  uatQueue,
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
      return target.chatId
        ? { status: 'resolved', target }
        : { status: 'no_p2p', target };
    }

    if (users.length > 1) {
      return {
        status: 'ambiguous',
        targetKind: 'p2p',
        candidates: users.slice(0, 8).map((u) => mapUserCandidate(u, query)),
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
      return {
        status: 'ambiguous',
        targetKind: 'group',
        candidates: chats.slice(0, 8).map((c) => mapChatCandidate(c, query)),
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

export function formatTimelineForPrompt(messages, ownerOpenId) {
  const list = Array.isArray(messages) ? messages.filter(Boolean) : [];
  const sortedMessages = [...list].sort((a, b) => getCreateTimeMs(a) - getCreateTimeMs(b));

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

export function selectWindowMessages(timelineMessages, startMessageId, endMessageId) {
  const list = Array.isArray(timelineMessages) ? timelineMessages.filter(Boolean) : [];
  if (list.length === 0) return [];

  const sorted = [...list].sort((a, b) => getCreateTimeMs(a) - getCreateTimeMs(b));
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

  const mergedMessages = msgs
    .map((m) => {
      const id = getMsgId(m);
      const enriched = enrichedById.get(id);
      if (!enriched) return m;
      const merged = { ...m, ...enriched };
      if (
        (typeof m.create_time === 'number' || /^\d{10,}$/.test(String(m.create_time ?? ''))) &&
        typeof enriched.create_time === 'string' &&
        /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(enriched.create_time.trim())
      ) {
        merged.create_time = m.create_time;
      }
      return merged;
    })
    .sort((a, b) => getCreateTimeMs(a) - getCreateTimeMs(b));

  const combinedText = mergedMessages
    .map((m) => {
      const content = typeof m?.content === 'string' ? m.content.trim() : '';
      return content || `[${getMsgType(m)}]`;
    })
    .filter(Boolean)
    .join('\n\n');

  const sheetOrBaseUrls = extractFeishuSheetOrBaseUrls(combinedText);
  for (const url of sheetOrBaseUrls) {
    warnings.push(`检测到飞书表格/多维表格链接（暂未自动读取）：${url}`);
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
