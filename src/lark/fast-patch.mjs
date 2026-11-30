import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_RESOURCE_DIR, resolveResourceDownloadDir } from '../types.mjs';

const DEFAULT_FEISHU_BASE_URL = 'https://open.feishu.cn';
const TOKEN_REFRESH_BUFFER_MS = 300_000;
const TOKEN_EXPIRED_CODES = new Set([99991661, 99991663, 99991668]);
const DEFAULT_MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

const MIME_EXT_MAP = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['image/bmp', '.bmp'],
  ['image/svg+xml', '.svg'],
  ['application/pdf', '.pdf'],
  ['text/plain', '.txt'],
  ['text/csv', '.csv'],
  ['application/json', '.json'],
  ['application/zip', '.zip'],
]);

function sanitizeSecretText(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

async function readJsonSafe(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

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

function getHeader(res, name) {
  const headers = res?.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return null;
}

function deriveExtFromContentType(contentType) {
  if (typeof contentType !== 'string' || !contentType.trim()) return '';
  const mime = contentType.split(';')[0].trim().toLowerCase();
  return MIME_EXT_MAP.get(mime) || '';
}

function sanitizeIdSegment(raw, fallback) {
  const cleaned = String(raw ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.\.+/g, '_')
    .replace(/^_+/, '');
  return cleaned || fallback;
}

function buildSafeResourcePath({ outDir, messageId, key, name, contentType }) {
  const rawName = String(name || '').replace(/\\/g, '/');
  const base = path.posix.basename(rawName);
  let safeBase = base
    .replace(/\.\.+/g, '')
    .replace(/[/\\]/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .replace(/\.+$/, '');

  if (safeBase === '.' || safeBase === '..') {
    safeBase = '';
  }

  if (safeBase.length > 120) {
    const ext = path.posix.extname(safeBase);
    const stemLimit = Math.max(1, 120 - ext.length);
    safeBase = `${safeBase.slice(0, stemLimit)}${ext}`;
  }

  const safeMsgId = sanitizeIdSegment(messageId, 'msg');
  const safeKey = sanitizeIdSegment(key, 'res');

  let fileName;
  if (safeBase) {
    const existingExt = path.posix.extname(safeBase);
    const derivedExt = !existingExt ? deriveExtFromContentType(contentType) : '';
    fileName = `${safeMsgId}_${safeKey}_${safeBase}${derivedExt}`;
  } else {
    const ext = deriveExtFromContentType(contentType) || '.bin';
    fileName = `${safeMsgId}_${safeKey}${ext}`;
  }

  const targetPath = path.resolve(outDir, fileName);
  const rel = path.relative(outDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Unsafe resource output path');
  }
  return targetPath;
}

function formatXmlTag(tagName, { key = '', name = '' } = {}) {
  const parts = [tagName];
  if (key) {
    parts.push(`key="${String(key).replace(/"/g, '&quot;')}"`);
  }
  if (name) {
    parts.push(`name="${String(name).replace(/"/g, '&quot;')}"`);
  }
  return `<${parts.join(' ')}/>`;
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
      if (el.tag === 'img') {
        return el.image_key ? `![Image](${el.image_key})` : '[image]';
      }
      if (el.tag === 'media') {
        return '[media]';
      }
      return el.text || '';
    })
    .join('');
}

function renderSimpleMessageContent(item) {
  const msgType = item?.msg_type || item?.message_type || 'text';
  const rawContent = item?.body?.content ?? item?.content;
  const rawText =
    typeof rawContent === 'string'
      ? rawContent
      : rawContent !== undefined && rawContent !== null
        ? JSON.stringify(rawContent)
        : '';

  if (msgType === 'text') {
    const parsed = parseJsonObjectSafe(rawContent);
    return typeof parsed?.text === 'string' ? parsed.text : rawText;
  }

  if (msgType === 'post') {
    const post = resolvePostPayload(rawContent);
    if (!post) return rawText;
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
        const key = f.file_key || f.key || '';
        const name = f.file_name || f.name || '';
        lines.push(formatXmlTag(f.is_folder ? 'folder' : 'file', { key, name }));
      }
    }
    return lines.length > 0 ? lines.join('\n') : rawText;
  }

  if (msgType === 'image') {
    const parsed = parseJsonObjectSafe(rawContent);
    const imageKey = parsed?.image_key || parsed?.key || '';
    return imageKey ? `![Image](${imageKey})` : '[image]';
  }

  if (msgType === 'file') {
    const parsed = parseJsonObjectSafe(rawContent);
    const key = parsed?.file_key || parsed?.key || '';
    const name = parsed?.file_name || parsed?.name || '';
    return key || name ? formatXmlTag('file', { key, name }) : '[file]';
  }

  if (msgType === 'audio' || msgType === 'video' || msgType === 'media') {
    const parsed = parseJsonObjectSafe(rawContent);
    const key = parsed?.file_key || parsed?.key || '';
    const name = parsed?.file_name || parsed?.name || '';
    return key || name ? formatXmlTag(msgType, { key, name }) : `[${msgType}]`;
  }

  return rawText || `[${msgType}]`;
}

function collectSimpleResources(item, descriptors, seenKeys) {
  const msgId = item?.message_id || '';
  if (!msgId) return;
  const msgType = item?.msg_type || item?.message_type || 'text';
  if (msgType === 'sticker') return;

  const rawContent = item?.body?.content ?? item?.content;
  const addDescriptor = (key, type, name) => {
    if (!key) return;
    const dedupeKey = `${msgId}:${type}:${key}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    descriptors.push({ message_id: msgId, key, type, name: name || '' });
  };

  if (msgType === 'image') {
    const parsed = parseJsonObjectSafe(rawContent);
    addDescriptor(parsed?.image_key || parsed?.key, 'image', parsed?.name || '');
    return;
  }

  if (msgType === 'file' || msgType === 'audio' || msgType === 'video' || msgType === 'media') {
    const parsed = parseJsonObjectSafe(rawContent);
    addDescriptor(
      parsed?.file_key || parsed?.key,
      'file',
      parsed?.file_name || parsed?.name || ''
    );
    return;
  }

  if (msgType === 'post') {
    const post = resolvePostPayload(rawContent);
    if (!post) return;
    if (Array.isArray(post.content)) {
      for (const paragraph of post.content) {
        if (!Array.isArray(paragraph)) continue;
        for (const el of paragraph) {
          if (!el || typeof el !== 'object') continue;
          if (el.tag === 'img') {
            addDescriptor(el.image_key || el.key, 'image', el.name || '');
          } else if (el.tag === 'media') {
            addDescriptor(el.file_key || el.key, 'file', el.file_name || el.name || '');
          }
        }
      }
    }
    if (Array.isArray(post.files)) {
      for (const f of post.files) {
        if (!f || typeof f !== 'object' || f.is_folder) continue;
        addDescriptor(f.file_key || f.key, 'file', f.file_name || f.name || '');
      }
    }
  }
}

async function readResponseBufferBounded(res, maxAttachmentBytes, onExceed) {
  let totalBytes = 0;
  const chunks = [];

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        totalBytes += buf.length;
        if (totalBytes > maxAttachmentBytes) {
          onExceed?.();
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          return { exceeded: true, totalBytes, buffer: null };
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // ignore releaseLock error
      }
    }
    return { exceeded: false, totalBytes, buffer: Buffer.concat(chunks, totalBytes) };
  }

  if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    for await (const value of res.body) {
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      totalBytes += buf.length;
      if (totalBytes > maxAttachmentBytes) {
        onExceed?.();
        try {
          res.body.destroy?.();
        } catch {
          // ignore destroy error
        }
        return { exceeded: true, totalBytes, buffer: null };
      }
      chunks.push(buf);
    }
    return { exceeded: false, totalBytes, buffer: Buffer.concat(chunks, totalBytes) };
  }

  if (typeof res.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    totalBytes = buf.length;
    if (totalBytes > maxAttachmentBytes) {
      onExceed?.();
      return { exceeded: true, totalBytes, buffer: null };
    }
    return { exceeded: false, totalBytes, buffer: buf };
  }

  return { exceeded: false, totalBytes: 0, buffer: Buffer.alloc(0) };
}

async function runWithConcurrency(items, limit, workerFn) {
  if (items.length === 0) return [];
  const concurrency = Math.max(1, Math.floor(Number(limit) || 4));
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export class FeishuFastPatcher {
  constructor({
    appId = '',
    appSecret = '',
    fetchFn = globalThis.fetch,
    baseUrl = DEFAULT_FEISHU_BASE_URL,
    timeoutMs = 5000,
    logger = null,
  } = {}) {
    this.appId = typeof appId === 'string' ? appId.trim() : String(appId ?? '').trim();
    this.appSecret = typeof appSecret === 'string' ? appSecret.trim() : String(appSecret ?? '').trim();
    this.fetchFn = fetchFn;
    this.baseUrl = String(baseUrl || DEFAULT_FEISHU_BASE_URL).replace(/\/+$/, '');
    const parsedTimeout = Number(timeoutMs);
    this.timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 5000;
    this.logger = logger;

    this._token = null;
    this._previousToken = null;
    this._expiresAtMs = 0;
    this._refreshPromise = null;
  }

  isEnabled() {
    return Boolean(this.appId && this.appSecret && typeof this.fetchFn === 'function');
  }

  _sanitize(text) {
    return sanitizeSecretText(text, [this.appSecret, this._token, this._previousToken]);
  }

  async getTenantAccessToken({ forceRefresh = false } = {}) {
    if (!this.isEnabled()) {
      throw new Error('FeishuFastPatcher is not enabled');
    }

    if (!forceRefresh && this._token && Date.now() < this._expiresAtMs - TOKEN_REFRESH_BUFFER_MS) {
      return this._token;
    }

    if (forceRefresh) {
      if (this._token) {
        this._previousToken = this._token;
      }
      this._token = null;
      this._expiresAtMs = 0;
    }

    if (this._refreshPromise) {
      return this._refreshPromise;
    }

    const url = `${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`;
    const refreshPromise = (async () => {
      let res;
      try {
        res = await this.fetchFn(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({
            app_id: this.appId,
            app_secret: this.appSecret,
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const msg = this._sanitize(err?.message || String(err));
        throw new Error(`Failed to fetch tenant_access_token: ${msg}`);
      }

      const data = await readJsonSafe(res);
      const token = data?.tenant_access_token;
      if (!res?.ok || data?.code !== 0 || typeof token !== 'string' || !token) {
        const detail = this._sanitize(data?.msg || data?.message || `HTTP ${res?.status ?? 'unknown'}`);
        const codePart = data?.code !== undefined ? ` (code=${data.code})` : '';
        throw new Error(`Feishu auth error${codePart}: ${detail}`);
      }

      const expireSec = Number(data.expire);
      const ttlMs = (Number.isFinite(expireSec) && expireSec > 0 ? expireSec : 7200) * 1000;
      this._token = token;
      this._expiresAtMs = Date.now() + ttlMs;
      return token;
    })();

    this._refreshPromise = refreshPromise;
    try {
      return await refreshPromise;
    } finally {
      if (this._refreshPromise === refreshPromise) {
        this._refreshPromise = null;
      }
    }
  }

  async _sendPatch({ messageId, content, token }) {
    const url = `${this.baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`;
    const res = await this.fetchFn(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ content }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const data = await readJsonSafe(res);
    return { res, data };
  }

  async _postMessage({ userId, msgType, content, uuid, token }) {
    const url = `${this.baseUrl}/open-apis/im/v1/messages?receive_id_type=open_id`;
    const body = {
      receive_id: userId,
      msg_type: msgType,
      content,
      ...(uuid ? { uuid } : {}),
    };
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const data = await readJsonSafe(res);
    return { res, data };
  }

  async _executeWithTokenRetry(requestFn) {
    try {
      let token = await this.getTenantAccessToken();
      let { res, data } = await requestFn(token);

      const isTokenRejected =
        res?.status === 401 || TOKEN_EXPIRED_CODES.has(Number(data?.code));

      if (isTokenRejected) {
        token = await this.getTenantAccessToken({ forceRefresh: true });
        ({ res, data } = await requestFn(token));
      }

      if (res?.ok && data?.code === 0) {
        return {
          ok: true,
          status: res.status,
          exitCode: 0,
          data,
          transport: 'fast_http',
        };
      }

      const rawMessage = data?.msg || data?.message || `HTTP ${res?.status ?? 'unknown'}`;
      return {
        ok: false,
        status: res?.status ?? 0,
        exitCode: 1,
        data,
        error: {
          type: 'http_error',
          code: data?.code,
          message: this._sanitize(rawMessage),
        },
        transport: 'fast_http',
      };
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return {
        ok: false,
        status: 0,
        exitCode: 1,
        data: null,
        error: {
          type: isTimeout ? 'timeout' : 'network_error',
          message: this._sanitize(err?.message || String(err)),
        },
        transport: 'fast_http',
      };
    }
  }

  async _sendMessage({ userId, msgType, content, idempotencyKey } = {}) {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : String(userId ?? '').trim();
    if (!cleanUserId) {
      return {
        ok: false,
        status: 0,
        exitCode: 1,
        data: null,
        error: { type: 'validation_error', message: 'userId is required' },
        transport: 'fast_http',
      };
    }

    if (!this.isEnabled()) {
      return {
        ok: false,
        status: 0,
        exitCode: 1,
        data: null,
        error: { type: 'not_configured', message: 'FeishuFastPatcher is not enabled' },
        transport: 'fast_http',
      };
    }

    const cleanUuid = idempotencyKey ? String(idempotencyKey).slice(0, 50) : '';
    return this._executeWithTokenRetry((token) =>
      this._postMessage({
        userId: cleanUserId,
        msgType,
        content,
        uuid: cleanUuid,
        token,
      })
    );
  }

  sendInteractiveCard({ userId, card, idempotencyKey } = {}) {
    const content = typeof card === 'string' ? card : JSON.stringify(card);
    return this._sendMessage({ userId, msgType: 'interactive', content, idempotencyKey });
  }

  sendPlainText({ userId, text, idempotencyKey } = {}) {
    const content = JSON.stringify({ text: String(text ?? '') });
    return this._sendMessage({ userId, msgType: 'text', content, idempotencyKey });
  }

  async addMessageReaction({ messageId, emojiType = 'THINKING' } = {}) {
    const cleanMessageId =
      typeof messageId === 'string' ? messageId.trim() : String(messageId ?? '').trim();
    const cleanEmoji =
      typeof emojiType === 'string' ? emojiType.trim() : String(emojiType ?? '').trim();
    if (!cleanMessageId) {
      return {
        ok: false,
        status: 0,
        exitCode: 1,
        data: null,
        reactionId: '',
        error: { type: 'validation_error', message: 'messageId is required' },
        transport: 'fast_http',
      };
    }
    if (!cleanEmoji) {
      return {
        ok: false,
        status: 0,
        exitCode: 1,
        data: null,
        reactionId: '',
        error: { type: 'validation_error', message: 'emojiType is required' },
        transport: 'fast_http',
      };
    }
    if (!this.isEnabled()) {
      return {
        ok: false,
        status: 0,
        exitCode: 1,
        data: null,
        reactionId: '',
        error: { type: 'not_configured', message: 'FeishuFastPatcher is not enabled' },
        transport: 'fast_http',
      };
    }

    const url = `${this.baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(cleanMessageId)}/reactions`;
    const body = JSON.stringify({ reaction_type: { emoji_type: cleanEmoji } });
    const res = await this._executeWithTokenRetry(async (token) => {
      const httpRes = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const data = await readJsonSafe(httpRes);
      return { res: httpRes, data };
    });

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
        status: 0,
        exitCode: 1,
        data: null,
        error: { type: 'validation_error', message: 'messageId and reactionId are required' },
        transport: 'fast_http',
      };
    }
    if (!this.isEnabled()) {
      return {
        ok: false,
        status: 0,
        exitCode: 1,
        data: null,
        error: { type: 'not_configured', message: 'FeishuFastPatcher is not enabled' },
        transport: 'fast_http',
      };
    }

    const url = `${this.baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(cleanMessageId)}/reactions/${encodeURIComponent(cleanReactionId)}`;
    return this._executeWithTokenRetry(async (token) => {
      const httpRes = await this.fetchFn(url, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const data = await readJsonSafe(httpRes);
      return { res: httpRes, data };
    });
  }

  async patchInteractiveCard({ messageId, card } = {}) {
    const cleanMessageId = typeof messageId === 'string' ? messageId.trim() : String(messageId ?? '').trim();
    if (!cleanMessageId) {
      return {
        ok: false,
        status: 0,
        exitCode: 1,
        data: null,
        error: { type: 'validation_error', message: 'messageId is required' },
        transport: 'fast_http',
      };
    }

    if (!this.isEnabled()) {
      return {
        ok: false,
        status: 0,
        exitCode: 1,
        data: null,
        error: { type: 'not_configured', message: 'FeishuFastPatcher is not enabled' },
        transport: 'fast_http',
      };
    }

    const content = typeof card === 'string' ? card : JSON.stringify(card);
    return this._executeWithTokenRetry((token) =>
      this._sendPatch({ messageId: cleanMessageId, content, token })
    );
  }

  async _fetchJsonGet(url, { timeoutMs } = {}) {
    const effectiveTimeout = timeoutMs ?? this.timeoutMs;
    return this._executeWithTokenRetry(async (token) => {
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(effectiveTimeout),
      });
      const data = await readJsonSafe(res);
      return { res, data };
    });
  }

  async _downloadResource({ descriptor, outDir, maxAttachmentBytes }) {
    const { message_id: messageId, key, type, name } = descriptor;
    const url = `${this.baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=${encodeURIComponent(type)}`;
    const downloadTimeout = Math.max(this.timeoutMs, 30000);

    const attemptDownload = async (token) => {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new DOMException('Download timed out', 'TimeoutError'));
      }, downloadTimeout);
      timer.unref?.();

      try {
        const res = await this.fetchFn(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
          },
          signal: controller.signal,
        });

        if (!res?.ok) {
          const errData = await readJsonSafe(res);
          const isTokenRejected =
            res?.status === 401 || TOKEN_EXPIRED_CODES.has(Number(errData?.code));
          return { retryToken: isTokenRejected, res, errData };
        }

        const rawLen = getHeader(res, 'content-length');
        if (rawLen !== null && rawLen !== undefined && String(rawLen).trim() !== '') {
          const contentLength = Number(rawLen);
          if (Number.isFinite(contentLength) && contentLength > maxAttachmentBytes) {
            controller.abort();
            try {
              await res.body?.cancel?.();
            } catch {
              // ignore cancel error
            }
            return {
              result: {
                message_id: messageId,
                key,
                type,
                name: name || '',
                size_bytes: contentLength,
                error: 'exceeds_max_attachment_bytes',
              },
            };
          }
        }

        const streamResult = await readResponseBufferBounded(res, maxAttachmentBytes, () => {
          controller.abort();
        });
        if (streamResult.exceeded) {
          return {
            result: {
              message_id: messageId,
              key,
              type,
              name: name || '',
              size_bytes: streamResult.totalBytes,
              error: 'exceeds_max_attachment_bytes',
            },
          };
        }

        const contentType = getHeader(res, 'content-type') || '';
        const targetPath = buildSafeResourcePath({
          outDir,
          messageId,
          key,
          name,
          contentType,
        });
        fs.writeFileSync(targetPath, streamResult.buffer);
        return {
          result: {
            message_id: messageId,
            key,
            type,
            name: name || '',
            local_path: targetPath,
            size_bytes: streamResult.totalBytes,
          },
        };
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      let token = await this.getTenantAccessToken();
      let attempt = await attemptDownload(token);

      if (attempt.retryToken) {
        token = await this.getTenantAccessToken({ forceRefresh: true });
        attempt = await attemptDownload(token);
      }

      if (attempt.result) {
        return attempt.result;
      }

      const rawMsg =
        attempt.errData?.msg ||
        attempt.errData?.message ||
        `HTTP ${attempt.res?.status ?? 'unknown'}`;
      const codePart =
        attempt.errData?.code !== undefined ? ` (code=${attempt.errData.code})` : '';
      return {
        message_id: messageId,
        key,
        type,
        name: name || '',
        error: this._sanitize(`${rawMsg}${codePart}`),
      };
    } catch (err) {
      return {
        message_id: messageId,
        key,
        type,
        name: name || '',
        error: this._sanitize(err?.message || String(err)),
      };
    }
  }

  async _normalizeMgetItem(item) {
    const msgType = item?.msg_type || item?.message_type || 'text';
    const senderName = item?.sender?.sender_name || item?.sender?.name || item?.sender_name || '';
    const senderId = item?.sender?.id || item?.sender_id || '';
    const descriptors = [];
    const seenKeys = new Set();

    let content;
    if (msgType === 'merge_forward' && item?.message_id) {
      const subUrl = `${this.baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(item.message_id)}`;
      const subRes = await this._fetchJsonGet(subUrl, {
        timeoutMs: Math.max(this.timeoutMs, 15000),
      });
      if (!subRes.ok) {
        return { errorRes: subRes };
      }
      const rawSubItems = Array.isArray(subRes.data?.data?.items)
        ? subRes.data.data.items
        : Array.isArray(subRes.data?.data?.messages)
          ? subRes.data.data.messages
          : [];
      const subItems = rawSubItems
        .filter((it) => it && it.message_id !== item.message_id)
        .sort((a, b) => Number(a.create_time || 0) - Number(b.create_time || 0));

      const lines = [];
      for (const sub of subItems) {
        const subSender =
          sub.sender?.sender_name ||
          sub.sender?.name ||
          sub.sender_name ||
          sub.sender?.id ||
          sub.sender_id ||
          'unknown';
        const subRendered = renderSimpleMessageContent(sub);
        lines.push(`[${subSender}] ${subRendered}`);
        collectSimpleResources(sub, descriptors, seenKeys);
      }
      content = lines.length > 0 ? lines.join('\n') : '[merge_forward]';
    } else {
      content = renderSimpleMessageContent(item);
      collectSimpleResources(item, descriptors, seenKeys);
    }

    const normalized = {
      message_id: item?.message_id || '',
      msg_type: msgType,
      message_type: msgType,
      create_time: item?.create_time,
      update_time: item?.update_time,
      chat_id: item?.chat_id,
      message_position: item?.message_position,
      parent_id: item?.parent_id,
      root_id: item?.root_id,
      thread_id: item?.thread_id,
      deleted: item?.deleted,
      sender: {
        ...(item?.sender || {}),
        name: senderName,
      },
      sender_id: senderId,
      sender_name: senderName,
      body: item?.body,
      content,
      resources: [],
    };

    return { normalized, descriptors };
  }

  async mgetMessages({
    messageIds,
    downloadResources = false,
    cwd,
    maxAttachmentBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
    maxConcurrency = 4,
  } = {}) {
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      return {
        ok: true,
        status: 200,
        exitCode: 0,
        data: { ok: true, data: { messages: [] } },
        transport: 'fast_http',
      };
    }

    if (!this.isEnabled()) {
      return {
        ok: false,
        status: 0,
        exitCode: 1,
        data: null,
        error: { type: 'not_configured', message: 'FeishuFastPatcher is not enabled' },
        transport: 'fast_http',
      };
    }

    const cleanIds = messageIds.map((id) => String(id ?? '').trim()).filter(Boolean);
    if (cleanIds.length === 0) {
      return {
        ok: true,
        status: 200,
        exitCode: 0,
        data: { ok: true, data: { messages: [] } },
        transport: 'fast_http',
      };
    }

    const rawItems = [];
    for (let i = 0; i < cleanIds.length; i += 50) {
      const chunkIds = cleanIds.slice(i, i + 50);
      const params = new URLSearchParams();
      params.set('card_msg_content_type', 'raw_card_content');
      params.set('with_sender_name', 'true');
      for (const id of chunkIds) {
        params.append('message_ids', id);
      }
      const url = `${this.baseUrl}/open-apis/im/v1/messages/mget?${params.toString()}`;
      const batchRes = await this._fetchJsonGet(url, {
        timeoutMs: Math.max(this.timeoutMs, 15000),
      });
      if (!batchRes.ok) {
        return batchRes;
      }

      const chunkItems = Array.isArray(batchRes.data?.data?.items)
        ? batchRes.data.data.items
        : Array.isArray(batchRes.data?.data?.messages)
          ? batchRes.data.data.messages
          : [];
      rawItems.push(...chunkItems);
    }

    const messages = [];
    const downloadTasks = [];
    for (const item of rawItems) {
      const { errorRes, normalized, descriptors } = await this._normalizeMgetItem(item);
      if (errorRes) {
        return errorRes;
      }
      messages.push(normalized);
      if (downloadResources && descriptors.length > 0) {
        for (const descriptor of descriptors) {
          downloadTasks.push({ msg: normalized, descriptor });
        }
      }
    }

    if (downloadResources && downloadTasks.length > 0) {
      const outDir = resolveResourceDownloadDir(cwd || DEFAULT_RESOURCE_DIR);
      fs.mkdirSync(outDir, { recursive: true });
      const effectiveMaxBytes =
        typeof maxAttachmentBytes === 'number' && Number.isFinite(maxAttachmentBytes) && maxAttachmentBytes >= 0
          ? maxAttachmentBytes
          : DEFAULT_MAX_ATTACHMENT_BYTES;

      const downloaded = await runWithConcurrency(downloadTasks, maxConcurrency, (task) =>
        this._downloadResource({
          descriptor: task.descriptor,
          outDir,
          maxAttachmentBytes: effectiveMaxBytes,
        })
      );

      for (let i = 0; i < downloadTasks.length; i += 1) {
        downloadTasks[i].msg.resources.push(downloaded[i]);
      }
    }

    return {
      ok: true,
      status: 200,
      exitCode: 0,
      data: { ok: true, data: { messages } },
      transport: 'fast_http',
    };
  }
}
