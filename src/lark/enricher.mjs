import fs from 'node:fs';
import path from 'node:path';

const FEISHU_DOC_URL_RE =
  /https?:\/\/[^\s<>"'`|()[\]{}（）【】《》“”‘’，。；：！？、]+?\/(?:docx|wiki)\/[^\s<>"'`|()[\]{}（）【】《》“”‘’，。；：！？、]+/gi;

export function extractFeishuDocUrls(text) {
  if (typeof text !== 'string' || !text) return [];
  const matches = text.match(FEISHU_DOC_URL_RE) || [];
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

export function buildSourceAppLink({ chatId, chatType, senderOpenId } = {}) {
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

function getMsgId(msg) {
  return msg?.message_id || msg?.id || '';
}

function getMsgType(msg) {
  return msg?.message_type || msg?.msg_type || 'text';
}

function getSenderId(msg) {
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

function getCreateTimeMs(msg) {
  const raw = msg?.create_time ?? msg?.timestamp;
  if (raw === undefined || raw === null || raw === '') return 0;
  const num = Number(raw);
  if (Number.isFinite(num)) return num;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
}

function unwrapMgetMessages(res) {
  const payload = res?.data?.data ?? res?.data ?? {};
  return Array.isArray(payload.messages) ? payload.messages : [];
}

function unwrapChatMessages(res) {
  const payload = res?.data?.data ?? res?.data ?? {};
  return Array.isArray(payload.messages) ? payload.messages : [];
}

function normalizeResource(resource, resourceDir) {
  if (!resource || resource.error) return null;
  let localPath = resource.local_path || resource.localPath || '';
  if (localPath && resourceDir && !path.isAbsolute(localPath)) {
    localPath = path.resolve(resourceDir, localPath);
  }
  return {
    message_id: resource.message_id || '',
    key: resource.key || resource.file_key || '',
    type: resource.type || 'file',
    local_path: localPath,
    size_bytes: resource.size_bytes ?? null,
  };
}

function collectResourcesFromMessage(msg, resourceDir, attachmentMap) {
  const lists = [msg?.resources];
  if (Array.isArray(msg?.thread_replies)) {
    for (const reply of msg.thread_replies) {
      lists.push(reply?.resources);
    }
  }
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const r of list) {
      const norm = normalizeResource(r, resourceDir);
      if (!norm) continue;
      const dedupeKey = `${norm.message_id}:${norm.key}:${norm.local_path}`;
      if (!attachmentMap.has(dedupeKey)) {
        attachmentMap.set(dedupeKey, norm);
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

const MEDIA_MESSAGE_TYPES = new Set(['image', 'file', 'audio', 'video', 'media', 'post']);

export async function enrichIncomingBatch({ batch, larkCli, uatQueue, resourceDir } = {}) {
  const inputMessages = Array.isArray(batch) ? batch.filter(Boolean) : [];
  if (inputMessages.length === 0) {
    return {
      combinedText: '',
      attachments: [],
      docExcerpts: [],
      sourceAppLink: '',
      rawMessages: [],
      originalSenderOpenId: '',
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
      try {
        const res = await larkCli.mgetMessages({
          messageIds: [messageId],
          as: 'bot',
          downloadResources: true,
          cwd: resourceDir,
        });
        if (res?.ok) {
          for (const fetched of unwrapMgetMessages(res)) {
            const fid = getMsgId(fetched) || messageId;
            enrichedById.set(fid, fetched);
            collectResourcesFromMessage(fetched, resourceDir, attachmentMap);
          }
        }
      } catch {
        // Keep original message if mget fails
      }
    } else if (MEDIA_MESSAGE_TYPES.has(msgType)) {
      nonMergeMediaIds.push(messageId);
    }
  }

  if (nonMergeMediaIds.length > 0 && larkCli?.mgetMessages) {
    try {
      const res = await larkCli.mgetMessages({
        messageIds: nonMergeMediaIds,
        as: 'bot',
        downloadResources: true,
        cwd: resourceDir,
      });
      if (res?.ok) {
        for (const fetched of unwrapMgetMessages(res)) {
          const fid = getMsgId(fetched);
          if (fid) enrichedById.set(fid, fetched);
          collectResourcesFromMessage(fetched, resourceDir, attachmentMap);
        }
      }
    } catch {
      // Non-fatal fallback
    }
  }

  // 2. For group @Joey batches, backfill trailing messages from the same sender
  const batchIds = new Set(inputMessages.map(getMsgId).filter(Boolean));
  const batchTimes = inputMessages.map(getCreateTimeMs).filter((t) => t > 0);
  const minBatchTime = batchTimes.length > 0 ? Math.min(...batchTimes) : 0;
  const maxBatchTime = batchTimes.length > 0 ? Math.max(...batchTimes) : 0;

  const backfilledMessages = [];
  const isGroup = inputMessages.some((m) => m.chat_type === 'group') || chatType === 'group';
  if (isGroup && chatId && originalSenderOpenId && larkCli?.listChatMessages) {
    try {
      const listRes = await runUat(() =>
        larkCli.listChatMessages({ chatId, pageSize: 20, as: 'user' })
      );
      if (listRes?.ok) {
        const chatMessages = unwrapChatMessages(listRes);
        // listChatMessages uses --order desc (newest first). If any batch message appears
        // in the returned page, its index gives exact server ordering free of minute-truncation.
        let maxAnchorIdx = -1;
        for (let i = 0; i < chatMessages.length; i += 1) {
          const id = getMsgId(chatMessages[i]);
          if (id && batchIds.has(id)) {
            maxAnchorIdx = i;
          }
        }

        const candidates = chatMessages
          .filter((m, idx) => {
            if (!m || m.deleted) return false;
            const id = getMsgId(m);
            if (!id || batchIds.has(id)) return false;
            const senderId = getSenderId(m);
            if (senderId !== originalSenderOpenId) return false;
            if (maxAnchorIdx !== -1 && idx > maxAnchorIdx) return false;

            const t = getCreateTimeMs(m);
            if (minBatchTime > 0) {
              if (t <= 0) return false;
              if (maxAnchorIdx === -1) {
                const effectiveMin = isMinutePrecisionMsg(m) ? t + 59999 : t;
                if (effectiveMin < minBatchTime) return false;
              }
              if (maxBatchTime > 0 && t > maxBatchTime + 120000) return false;
            }
            return true;
          })
          .sort((a, b) => getCreateTimeMs(a) - getCreateTimeMs(b));

        for (const candidate of candidates) {
          const cid = getMsgId(candidate);
          batchIds.add(cid);
          backfilledMessages.push(candidate);
          collectResourcesFromMessage(candidate, resourceDir, attachmentMap);
          const cType = getMsgType(candidate);
          if ((cType === 'merge_forward' || MEDIA_MESSAGE_TYPES.has(cType)) && larkCli?.mgetMessages) {
            try {
              const res = await larkCli.mgetMessages({
                messageIds: [cid],
                as: 'bot',
                downloadResources: true,
                cwd: resourceDir,
              });
              if (res?.ok) {
                for (const fetched of unwrapMgetMessages(res)) {
                  const fid = getMsgId(fetched) || cid;
                  enrichedById.set(fid, fetched);
                  collectResourcesFromMessage(fetched, resourceDir, attachmentMap);
                }
              }
            } catch {
              // Ignore per-message enrichment error
            }
          }
        }
      }
    } catch {
      // Backfill failure is non-fatal
    }
  }

  // Merge original + backfilled messages in chronological order (deduped by message_id)
  const seenCombinedIds = new Set();
  const combinedRaw = [...inputMessages, ...backfilledMessages]
    .filter((m) => {
      const id = getMsgId(m);
      if (!id) return true;
      if (seenCombinedIds.has(id)) return false;
      seenCombinedIds.add(id);
      return true;
    })
    .map((m) => {
      const id = getMsgId(m);
      const enriched = enrichedById.get(id);
      if (!enriched) return m;
      const merged = { ...m, ...enriched };
      if (isNumericMsTimestamp(m.create_time) && isMinutePrecisionMsg(enriched)) {
        merged.create_time = m.create_time;
      }
      return merged;
    })
    .sort((a, b) => getCreateTimeMs(a) - getCreateTimeMs(b));

  const textParts = [];
  for (const m of combinedRaw) {
    const part = formatMessageText(m);
    if (part) textParts.push(part);
  }
  const combinedText = textParts.join('\n\n');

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

  const sourceAppLink = buildSourceAppLink({
    chatId,
    chatType,
    senderOpenId: originalSenderOpenId,
  });

  return {
    combinedText,
    attachments: Array.from(attachmentMap.values()),
    docExcerpts,
    sourceAppLink,
    rawMessages: combinedRaw,
    originalSenderOpenId,
  };
}
