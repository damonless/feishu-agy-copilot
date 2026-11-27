import fs from 'node:fs';
import path from 'node:path';
import { extractAttachmentPreviews } from './attachments.mjs';

const FEISHU_HOST_PATTERN =
  '(?:[a-zA-Z0-9-]+\\.)*(?:feishu\\.cn|larksuite\\.com|larkoffice\\.com|doubao\\.com)';
const URL_BOUNDARY = '[^\\s<>"\'`|()[\\]{}（）【】《》“”‘’，。；：！？、]';

const FEISHU_DOC_URL_RE = new RegExp(
  `https?:\\/\\/${FEISHU_HOST_PATTERN}\\/(?:[^/\\s<>"'\`|()[\\]{}（）【】《》“”‘’，。；：！？、]+\\/)*(?:docx|wiki)\\/${URL_BOUNDARY}+`,
  'gi'
);

const FEISHU_SHEET_BASE_URL_RE = new RegExp(
  `https?:\\/\\/${FEISHU_HOST_PATTERN}\\/(?:[^/\\s<>"'\`|()[\\]{}（）【】《》“”‘’，。；：！？、]+\\/)*(?:sheets|base)\\/${URL_BOUNDARY}+`,
  'gi'
);

const FEISHU_CLOUD_DOC_URL_RE = new RegExp(
  `https?:\\/\\/${FEISHU_HOST_PATTERN}\\/(?:[^/\\s<>"'\`|()[\\]{}（）【】《》“”‘’，。；：！？、]+\\/)*(?:docx|docs|wiki|sheets|base|slides|mindnotes|file|drive\\/folder)\\/${URL_BOUNDARY}+`,
  'gi'
);

function extractUrlsByRegex(text, regex) {
  if (typeof text !== 'string' || !text) return [];
  regex.lastIndex = 0;
  const matches = text.match(regex) || [];
  const seen = new Set();
  const result = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?'"`|\]\)>）)】》”’]+$/, '');
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      result.push(cleaned);
    }
  }
  return result;
}

export function extractFeishuDocUrls(text) {
  return extractUrlsByRegex(text, FEISHU_DOC_URL_RE);
}

export function extractFeishuSheetOrBaseUrls(text) {
  return extractUrlsByRegex(text, FEISHU_SHEET_BASE_URL_RE);
}

const FEISHU_UNSUPPORTED_CLOUD_URL_RE = new RegExp(
  `https?:\\/\\/${FEISHU_HOST_PATTERN}\\/(?:[^/\\s<>"'\`|()[\\]{}（）【】《》“”‘’，。；：！？、]+\\/)*(?:slides|mindnotes|file|drive\\/folder|docs)\\/${URL_BOUNDARY}+`,
  'gi'
);

export function extractFeishuUnsupportedCloudUrls(text) {
  return extractUrlsByRegex(text, FEISHU_UNSUPPORTED_CLOUD_URL_RE);
}

export function hasFeishuCloudLink(text) {
  return extractUrlsByRegex(text, FEISHU_CLOUD_DOC_URL_RE).length > 0;
}

export function buildSourceAppLink({ chatId, chatType, senderOpenId, messageAppLink } = {}) {
  if (typeof messageAppLink === 'string' && messageAppLink.trim()) {
    return messageAppLink.trim();
  }
  if (chatType === 'p2p' && senderOpenId) {
    return `https://applink.feishu.cn/client/chat/open?openId=${encodeURIComponent(senderOpenId)}`;
  }
  if (chatId) {
    return `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`;
  }
  if (senderOpenId) {
    return `https://applink.feishu.cn/client/chat/open?openId=${encodeURIComponent(senderOpenId)}`;
  }
  return '';
}

export function getMsgId(msg) {
  return msg?.message_id || msg?.id || '';
}

export function getMsgType(msg) {
  return msg?.message_type || msg?.msg_type || 'text';
}

export function getSenderId(msg) {
  return msg?.sender_id || msg?.sender?.id || msg?.sender?.sender_id?.open_id || '';
}

const MINUTE_PRECISION_TS_RE = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/;

function isMinutePrecisionMsg(msg) {
  const raw = msg?.create_time ?? msg?.timestamp;
  return typeof raw === 'string' && MINUTE_PRECISION_TS_RE.test(raw.trim());
}

function isNumericMsTimestamp(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw);
  if (typeof raw === 'string' && /^\d{10,}$/.test(raw.trim())) return true;
  return false;
}

export function getCreateTimeMs(msg) {
  const raw = msg?.create_time ?? msg?.timestamp;
  if (raw === undefined || raw === null || raw === '') return 0;
  const num = Number(raw);
  if (Number.isFinite(num)) return num;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function getMessagePosition(msg) {
  if (!msg || typeof msg !== 'object') return null;
  for (const raw of [msg.message_position, msg.position]) {
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
      return raw;
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (/^\d+$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isSafeInteger(num) && num >= 0) return num;
      }
    }
  }
  const link = typeof msg.message_app_link === 'string' ? msg.message_app_link : '';
  if (link) {
    const match = link.match(/[?&]position=(\d+)/);
    if (match) {
      const num = Number(match[1]);
      if (Number.isSafeInteger(num) && num >= 0) return num;
    }
  }
  return null;
}

export function sortMessagesChronologically(
  messages,
  { sourceOrder = 'asc', indexOrderMap = null } = {}
) {
  const list = Array.isArray(messages) ? messages.filter(Boolean) : [];
  if (list.length === 0) return [];

  const entries = list.map((msg, idx) => ({ msg, idx }));

  let effectiveSourceOrder;
  if (sourceOrder === 'desc' || sourceOrder === 'asc') {
    effectiveSourceOrder = sourceOrder;
  } else {
    let firstTs = 0;
    let lastTs = 0;
    for (const entry of entries) {
      const ts = getCreateTimeMs(entry.msg);
      if (ts > 0) {
        if (firstTs === 0) firstTs = ts;
        lastTs = ts;
      }
    }
    effectiveSourceOrder = firstTs > 0 && lastTs > 0 && firstTs > lastTs ? 'desc' : 'asc';
  }

  const hasIndexMap = indexOrderMap instanceof Map;
  const distinctNonEmptyChats = new Set();
  for (const entry of entries) {
    const cid = String(entry.msg?.chat_id || '').trim();
    if (cid) distinctNonEmptyChats.add(cid);
  }
  const singleChatScope = distinctNonEmptyChats.size <= 1;

  const compareWithinChat = (A, B) => {
    const idA = getMsgId(A.msg);
    const idB = getMsgId(B.msg);
    if (hasIndexMap && idA && idB && indexOrderMap.has(idA) && indexOrderMap.has(idB)) {
      const idxDiff = indexOrderMap.get(idB) - indexOrderMap.get(idA);
      if (idxDiff !== 0) return idxDiff;
      return 0;
    }
    const posA = getMessagePosition(A.msg);
    const posB = getMessagePosition(B.msg);
    if (posA !== null && posB !== null && posA !== posB) {
      return posA - posB;
    }
    return 0;
  };

  entries.sort((A, B) => {
    const tA = getCreateTimeMs(A.msg);
    const tB = getCreateTimeMs(B.msg);

    if (singleChatScope) {
      const withinChatCmp = compareWithinChat(A, B);
      if (withinChatCmp !== 0) return withinChatCmp;
      if (tA !== tB) return tA - tB;
    } else {
      if (tA !== tB) return tA - tB;
      const chatA = String(A.msg?.chat_id || '').trim();
      const chatB = String(B.msg?.chat_id || '').trim();
      const chatCmp = chatA.localeCompare(chatB);
      if (chatCmp !== 0) return chatCmp;
      if (chatA && chatB && chatA === chatB) {
        const withinChatCmp = compareWithinChat(A, B);
        if (withinChatCmp !== 0) return withinChatCmp;
      }
    }

    return effectiveSourceOrder === 'desc' ? B.idx - A.idx : A.idx - B.idx;
  });

  return entries.map((entry) => entry.msg);
}

export function mergeEnrichedMessage(m, enriched) {
  if (!enriched) return m;
  const merged = { ...m, ...enriched };
  if (isNumericMsTimestamp(m.create_time) && isMinutePrecisionMsg(enriched)) {
    merged.create_time = m.create_time;
  }
  for (const key of ['message_position', 'position']) {
    if (
      (merged[key] === undefined || merged[key] === null || merged[key] === '') &&
      m[key] !== undefined &&
      m[key] !== null &&
      m[key] !== ''
    ) {
      merged[key] = m[key];
    }
  }
  if (
    (!merged.message_app_link || !String(merged.message_app_link).trim()) &&
    typeof m.message_app_link === 'string' &&
    m.message_app_link.trim()
  ) {
    merged.message_app_link = m.message_app_link;
  }
  return merged;
}

function unwrapMgetMessages(res) {
  const payload = res?.data?.data ?? res?.data ?? {};
  return Array.isArray(payload.messages) ? payload.messages : [];
}

function unwrapChatMessages(res) {
  const payload = res?.data?.data ?? res?.data ?? {};
  return Array.isArray(payload.messages) ? payload.messages : [];
}

function parseAttrMap(attrText) {
  const attrs = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    attrs[m[1]] = m[2] ?? m[3] ?? '';
  }
  return attrs;
}

export function extractMessageFileNameHints(msg) {
  const byKey = new Map();
  let defaultName = '';

  const inspectRawContent = (raw) => {
    if (!raw) return;
    if (typeof raw === 'object') {
      const fn = raw.file_name || raw.name;
      const fk = raw.file_key || raw.key;
      if (typeof fn === 'string' && fn.trim()) {
        if (fk) byKey.set(fk, fn.trim());
        else if (!defaultName) defaultName = fn.trim();
      }
      return;
    }
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;

    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        inspectRawContent(parsed);
      } catch {
        // Not valid JSON, fall through to tag check
      }
    }

    const fileTagRe = /<file\b([^>]*?)\/?>/gi;
    let m;
    while ((m = fileTagRe.exec(trimmed)) !== null) {
      const attrs = parseAttrMap(m[1]);
      const fn = attrs.name || attrs.file_name || '';
      const fk = attrs.key || attrs.file_key || '';
      if (fn) {
        if (fk) byKey.set(fk, fn);
        else if (!defaultName) defaultName = fn;
      }
    }
  };

  inspectRawContent(msg?.body?.content);
  inspectRawContent(msg?.content);

  return { byKey, defaultName };
}

export function normalizeResource(resource, resourceDir, nameHints) {
  if (!resource || resource.error) return null;
  let localPath = resource.local_path || resource.localPath || '';
  if (localPath && resourceDir && !path.isAbsolute(localPath)) {
    localPath = path.resolve(resourceDir, localPath);
  }
  const key = resource.key || resource.file_key || '';
  const hintedName =
    resource.name ||
    resource.file_name ||
    (key && nameHints?.byKey?.get(key)) ||
    nameHints?.defaultName ||
    '';

  return {
    message_id: resource.message_id || '',
    key,
    type: resource.type || 'file',
    name: hintedName,
    local_path: localPath,
    size_bytes: resource.size_bytes ?? null,
  };
}

export function collectResourcesFromMessage(msg, resourceDir, attachmentMap) {
  const nameHints = extractMessageFileNameHints(msg);
  const lists = [msg?.resources];
  if (Array.isArray(msg?.thread_replies)) {
    for (const reply of msg.thread_replies) {
      lists.push(reply?.resources);
    }
  }
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const r of list) {
      const norm = normalizeResource(r, resourceDir, nameHints);
      if (!norm) continue;
      const dedupeKey = `${norm.message_id}:${norm.key}:${norm.local_path}`;
      if (!attachmentMap.has(dedupeKey)) {
        attachmentMap.set(dedupeKey, norm);
      } else if (!attachmentMap.get(dedupeKey).name && norm.name) {
        attachmentMap.get(dedupeKey).name = norm.name;
      }
    }
  }
}

function formatMessageText(msg) {
  const content = typeof msg?.content === 'string' ? msg.content.trim() : '';
  if (content) return content;
  const msgType = getMsgType(msg);
  return msgType ? `[${msgType}]` : '';
}

export function chunkArray(items, size = 50) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function fetchMessagesWithFallback({
  messageIds,
  larkCli,
  runUat,
  resourceDir,
  maxAttachmentBytes,
}) {
  if (!larkCli?.mgetMessages || !Array.isArray(messageIds) || messageIds.length === 0) {
    return [];
  }

  const results = [];
  for (const chunk of chunkArray(messageIds, 50)) {
    let fetched = [];
    try {
      const botRes = await larkCli.mgetMessages({
        messageIds: chunk,
        as: 'bot',
        downloadResources: true,
        cwd: resourceDir,
        maxAttachmentBytes,
      });
      if (botRes?.ok) {
        fetched = unwrapMgetMessages(botRes);
      }
    } catch {
      fetched = [];
    }

    if (fetched.length === 0) {
      try {
        const userRes = await runUat(() =>
          larkCli.mgetMessages({
            messageIds: chunk,
            as: 'user',
            downloadResources: true,
            cwd: resourceDir,
            maxAttachmentBytes,
          })
        );
        if (userRes?.ok) {
          fetched = unwrapMgetMessages(userRes);
        }
      } catch {
        // Non-fatal fallback
      }
    }

    results.push(...fetched);
  }

  return results;
}

const MEDIA_MESSAGE_TYPES = new Set(['image', 'file', 'audio', 'video', 'media', 'post']);
const DEFAULT_MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const PRECEDING_WINDOW_MS = 10 * 60 * 1000;
const PRECEDING_LIMIT = 5;

function hasOnlyOversizedResources(msg, maxAttachmentBytes) {
  if (!Array.isArray(msg?.resources) || msg.resources.length === 0) return false;
  return msg.resources.every(
    (r) => typeof r?.size_bytes === 'number' && r.size_bytes > maxAttachmentBytes
  );
}

export async function enrichIncomingBatch({
  batch,
  larkCli,
  uatQueue,
  resourceDir,
  maxAttachmentBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
} = {}) {
  const inputMessages = Array.isArray(batch) ? batch.filter(Boolean) : [];
  if (inputMessages.length === 0) {
    return {
      combinedText: '',
      attachments: [],
      attachmentPreviews: [],
      docExcerpts: [],
      sourceAppLink: '',
      rawMessages: [],
      originalSenderOpenId: '',
      warnings: [],
      backfilledMessageIds: [],
    };
  }

  const runUat = (fn) => (uatQueue && typeof uatQueue.run === 'function' ? uatQueue.run(fn) : fn());

  const firstMsg = inputMessages[0];
  const chatId = firstMsg.chat_id || '';
  const chatType = firstMsg.chat_type || '';
  const originalSenderOpenId = inputMessages.map(getSenderId).find(Boolean) || '';

  if (resourceDir && larkCli?.mgetMessages) {
    try {
      fs.mkdirSync(resourceDir, { recursive: true });
    } catch {
      // Ignore if directory cannot be created (e.g. read-only mock path)
    }
  }

  const enrichedById = new Map();
  const attachmentMap = new Map();

  // 1. Unfold merge_forward messages and download attachments for media/post messages
  const nonMergeMediaIds = [];
  for (const msg of inputMessages) {
    const messageId = getMsgId(msg);
    collectResourcesFromMessage(msg, resourceDir, attachmentMap);
    if (!messageId) continue;

    const msgType = getMsgType(msg);
    if (msgType === 'merge_forward' && larkCli?.mgetMessages) {
      const fetchedList = await fetchMessagesWithFallback({
        messageIds: [messageId],
        larkCli,
        runUat,
        resourceDir,
        maxAttachmentBytes,
      });
      for (const fetched of fetchedList) {
        const fid = getMsgId(fetched) || messageId;
        enrichedById.set(fid, fetched);
        collectResourcesFromMessage(fetched, resourceDir, attachmentMap);
      }
    } else if (MEDIA_MESSAGE_TYPES.has(msgType)) {
      if (!hasOnlyOversizedResources(msg, maxAttachmentBytes)) {
        nonMergeMediaIds.push(messageId);
      }
    }
  }

  if (nonMergeMediaIds.length > 0 && larkCli?.mgetMessages) {
    const fetchedList = await fetchMessagesWithFallback({
      messageIds: nonMergeMediaIds,
      larkCli,
      runUat,
      resourceDir,
      maxAttachmentBytes,
    });
    for (const fetched of fetchedList) {
      const fid = getMsgId(fetched);
      if (fid) enrichedById.set(fid, fetched);
      collectResourcesFromMessage(fetched, resourceDir, attachmentMap);
    }
  }

  // 2. For group @Joey batches, backfill up to 5 preceding messages (within 10 min, any sender)
  //    plus trailing messages from the same sender
  const batchIds = new Set(inputMessages.map(getMsgId).filter(Boolean));
  const batchTimes = inputMessages.map(getCreateTimeMs).filter((t) => t > 0);
  const minBatchTime = batchTimes.length > 0 ? Math.min(...batchTimes) : 0;
  const maxBatchTime = batchTimes.length > 0 ? Math.max(...batchTimes) : 0;

  const backfilledMessages = [];
  const chatDescIndexMap = new Map();
  const isGroup = inputMessages.some((m) => m.chat_type === 'group') || chatType === 'group';
  if (isGroup && chatId && originalSenderOpenId && larkCli?.listChatMessages) {
    try {
      const listRes = await runUat(() =>
        larkCli.listChatMessages({ chatId, pageSize: 20, as: 'user' })
      );
      if (listRes?.ok) {
        const chatMessages = unwrapChatMessages(listRes);
        // listChatMessages uses --order desc (newest first).
        let minAnchorIdx = -1;
        let maxAnchorIdx = -1;
        for (let i = 0; i < chatMessages.length; i += 1) {
          const id = getMsgId(chatMessages[i]);
          if (id && !chatDescIndexMap.has(id)) {
            chatDescIndexMap.set(id, i);
          }
          if (id && batchIds.has(id)) {
            if (minAnchorIdx === -1) minAnchorIdx = i;
            maxAnchorIdx = i;
          }
        }

        const trailingCandidates = [];
        const precedingCandidates = [];

        for (let idx = 0; idx < chatMessages.length; idx += 1) {
          const m = chatMessages[idx];
          if (!m || m.deleted) continue;
          const id = getMsgId(m);
          if (!id || batchIds.has(id)) continue;

          const t = getCreateTimeMs(m);
          const senderId = getSenderId(m);

          const isAfterAnchor =
            maxAnchorIdx !== -1
              ? idx < minAnchorIdx
              : minBatchTime > 0 &&
                t > 0 &&
                (isMinutePrecisionMsg(m) ? t + 59999 : t) >= minBatchTime;

          const isBeforeAnchor =
            maxAnchorIdx !== -1
              ? idx > maxAnchorIdx
              : minBatchTime > 0 && t > 0 && t < minBatchTime;

          if (isAfterAnchor) {
            if (senderId !== originalSenderOpenId) continue;
            if (maxBatchTime > 0 && t > maxBatchTime + 120000) continue;
            trailingCandidates.push(m);
          } else if (isBeforeAnchor) {
            if (minBatchTime > 0) {
              if (t <= 0) continue;
              if (minBatchTime - t > PRECEDING_WINDOW_MS) continue;
            }
            if (precedingCandidates.length < PRECEDING_LIMIT) {
              precedingCandidates.push(m);
            }
          }
        }

        const selectedBackfill = sortMessagesChronologically(
          [...precedingCandidates, ...trailingCandidates],
          { sourceOrder: 'desc', indexOrderMap: chatDescIndexMap }
        );

        const backfillMediaIds = [];
        for (const candidate of selectedBackfill) {
          const cid = getMsgId(candidate);
          if (batchIds.has(cid)) continue;
          batchIds.add(cid);
          backfilledMessages.push(candidate);
          collectResourcesFromMessage(candidate, resourceDir, attachmentMap);
          const cType = getMsgType(candidate);
          if (cType === 'merge_forward' || MEDIA_MESSAGE_TYPES.has(cType)) {
            if (cType === 'merge_forward' || !hasOnlyOversizedResources(candidate, maxAttachmentBytes)) {
              backfillMediaIds.push(cid);
            }
          }
        }

        if (backfillMediaIds.length > 0 && larkCli?.mgetMessages) {
          const fetchedList = await fetchMessagesWithFallback({
            messageIds: backfillMediaIds,
            larkCli,
            runUat,
            resourceDir,
            maxAttachmentBytes,
          });
          for (const fetched of fetchedList) {
            const fid = getMsgId(fetched);
            if (fid) enrichedById.set(fid, fetched);
            collectResourcesFromMessage(fetched, resourceDir, attachmentMap);
          }
        }
      }
    } catch {
      // Backfill failure is non-fatal
    }
  }

  // Merge original + backfilled messages in chronological order (deduped by message_id)
  const seenCombinedIds = new Set();
  const mergedCombined = [...inputMessages, ...backfilledMessages]
    .filter((m) => {
      const id = getMsgId(m);
      if (!id) return true;
      if (seenCombinedIds.has(id)) return false;
      seenCombinedIds.add(id);
      return true;
    })
    .map((m) => mergeEnrichedMessage(m, enrichedById.get(getMsgId(m))));
  const combinedRaw = sortMessagesChronologically(mergedCombined, {
    sourceOrder: 'asc',
    indexOrderMap: chatDescIndexMap,
  });

  const textParts = [];
  for (const m of combinedRaw) {
    const part = formatMessageText(m);
    if (part) textParts.push(part);
  }
  const combinedText = textParts.join('\n\n');

  const warnings = [];
  const sheetOrBaseUrls = extractFeishuSheetOrBaseUrls(combinedText);
  for (const url of sheetOrBaseUrls) {
    warnings.push(`检测到飞书表格/多维表格链接（暂不支持自动读取，建议截图或导出为 .xlsx/.csv 发送）：${url}`);
  }
  const unsupportedCloudUrls = extractFeishuUnsupportedCloudUrls(combinedText);
  for (const url of unsupportedCloudUrls) {
    warnings.push(`检测到飞书云盘/幻灯片/思维笔记链接（暂不支持自动读取，建议截图或粘贴正文）：${url}`);
  }

  // 3. Extract /docx/ and /wiki/ URLs and fetch markdown excerpts (capped at 4000 chars, max 2 docs)
  const docUrls = extractFeishuDocUrls(combinedText).slice(0, 2);
  const docExcerpts = [];
  for (const url of docUrls) {
    if (!larkCli?.fetchDoc) break;
    try {
      const docRes = await runUat(() => larkCli.fetchDoc({ url }));
      if (docRes?.ok) {
        const docObj = docRes.data?.data?.document ?? docRes.data?.document ?? docRes.data?.data ?? docRes.data;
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
  const { previews: attachmentPreviews, warnings: attachmentWarnings } =
    extractAttachmentPreviews(attachments, { maxBytes: maxAttachmentBytes });
  warnings.push(...attachmentWarnings);

  const newestAppLink = [...combinedRaw]
    .reverse()
    .map((m) => m?.message_app_link)
    .find((link) => typeof link === 'string' && link.trim());

  const sourceAppLink = buildSourceAppLink({
    chatId,
    chatType,
    senderOpenId: originalSenderOpenId,
    messageAppLink: newestAppLink,
  });

  const backfilledMessageIds = backfilledMessages.map(getMsgId).filter(Boolean);

  return {
    combinedText,
    attachments,
    attachmentPreviews,
    docExcerpts,
    sourceAppLink,
    rawMessages: combinedRaw,
    originalSenderOpenId,
    warnings,
    backfilledMessageIds,
  };
}
