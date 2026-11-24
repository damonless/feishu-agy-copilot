import { EventEmitter } from 'node:events';

export class FlagPoller extends EventEmitter {
  constructor({ larkCli, uatQueue, db, intervalMs = 60000, maxPagesPerTick = 5, logger } = {}) {
    super();
    this.larkCli = larkCli;
    this.uatQueue = uatQueue;
    this.db = db;
    this.intervalMs = intervalMs;
    this.maxPagesPerTick = maxPagesPerTick;
    this.logger = logger || console;
    this._timer = null;
    this._running = false;
    this._ticking = false;
    this._tickPromise = null;
  }

  #hasSeenChecker() {
    return (
      typeof this.db?.isMessageSeen === 'function' ||
      typeof this.db?.hasSeenMessage === 'function'
    );
  }

  #isAlreadySeen(messageId) {
    if (typeof this.db?.isMessageSeen === 'function') {
      return Boolean(this.db.isMessageSeen(messageId));
    }
    if (typeof this.db?.hasSeenMessage === 'function') {
      return Boolean(this.db.hasSeenMessage(messageId));
    }
    return false;
  }

  async tick() {
    if (this._ticking) return;
    this._ticking = true;

    const runUat = (fn) =>
      this.uatQueue && typeof this.uatQueue.run === 'function' ? this.uatQueue.run(fn) : fn();

    const tickWork = (async () => {
      try {
        await runUat(async () => {
          const savedToken = this.db.getKv('flag_page_token');
          const initialized = this.db.getKv('flag_initialized') === '1';
          const isColdStart =
            savedToken === null || savedToken === undefined || !initialized;

          let pageToken = savedToken || undefined;
          let lastPageToken = savedToken ?? '';
          let anySuccess = false;
          let completedAllPages = false;
          let pagesFetched = 0;

          while (pagesFetched < this.maxPagesPerTick) {
            pagesFetched += 1;
            const res = await this.larkCli.listFlags({ pageToken, pageSize: 50 });
            if (!res || !res.ok) {
              this.logger.warn?.(
                '[FlagPoller] listFlags failed:',
                res?.error?.message || res?.stderr || 'unknown error'
              );
              break;
            }

            anySuccess = true;
            const payload = res.data?.data ?? res.data ?? {};
            const flagItems = Array.isArray(payload.flag_items) ? payload.flag_items : [];
            const inlinedMessages = Array.isArray(payload.messages) ? payload.messages : [];
            const msgById = new Map();
            for (const m of inlinedMessages) {
              const id = m?.message_id || m?.id;
              if (id) msgById.set(id, m);
            }

            for (const item of flagItems) {
              const messageId =
                item?.message_id || item?.message?.message_id || item?.item_id;
              if (!messageId) continue;

              // Skip chat-level bookmarks (item_id starts with oc_ and has no message payload)
              if (String(messageId).startsWith('oc_') && !item?.message?.message_id) {
                continue;
              }

              if (isColdStart) {
                this.db.markMessageSeen(messageId, 'flag_cold_start');
              } else {
                if (this.#isAlreadySeen(messageId)) {
                  continue;
                }
                const marked = this.db.markMessageSeen(messageId, 'flag');
                if (!this.#hasSeenChecker() && marked === false) {
                  continue;
                }
                const inlined = item.message || msgById.get(messageId) || {};
                this.emit('flag_message', {
                  ...inlined,
                  ...item,
                  message_id: messageId,
                  chat_id: item.chat_id || inlined.chat_id || '',
                });
              }
            }

            if (typeof payload.page_token === 'string' && payload.page_token.length > 0) {
              lastPageToken = payload.page_token;
            }

            const hasMore = Boolean(payload.has_more);
            if (!hasMore) {
              completedAllPages = true;
              break;
            }

            if (!payload.page_token || payload.page_token === pageToken) {
              break;
            }
            pageToken = payload.page_token;
          }

          if (anySuccess) {
            this.db.setKv('flag_page_token', lastPageToken);
            if (isColdStart && completedAllPages) {
              this.db.setKv('flag_initialized', '1');
            }
          }
        });
      } finally {
        this._ticking = false;
        this._tickPromise = null;
      }
    })();

    this._tickPromise = tickWork;
    return tickWork;
  }

  start() {
    if (this._running) return;
    this._running = true;
    this.tick().catch((err) => {
      this.logger.warn?.('[FlagPoller] initial tick error:', err?.message || err);
    });
    this._timer = setInterval(() => {
      if (!this._running) return;
      this.tick().catch((err) => {
        this.logger.warn?.('[FlagPoller] tick error:', err?.message || err);
      });
    }, this.intervalMs);
    if (typeof this._timer.unref === 'function') {
      this._timer.unref();
    }
  }

  async stop({ timeoutMs = 3000 } = {}) {
    this._running = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (this._tickPromise) {
      let timer = null;
      const delayPromise = new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      try {
        await Promise.race([this._tickPromise.catch(() => {}), delayPromise]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }
}
