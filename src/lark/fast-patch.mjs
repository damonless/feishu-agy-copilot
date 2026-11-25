const DEFAULT_FEISHU_BASE_URL = 'https://open.feishu.cn';
const TOKEN_REFRESH_BUFFER_MS = 300_000;
const TOKEN_EXPIRED_CODES = new Set([99991661, 99991663, 99991668]);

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
}
