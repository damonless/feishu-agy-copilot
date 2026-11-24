export class MessageDebouncer {
  constructor({ textMs = 8000, mediaMs = 15000, maxWaitMs = 45000, onFlush, onError } = {}) {
    if (typeof onFlush !== 'function') {
      throw new TypeError('MessageDebouncer requires an onFlush callback function');
    }
    for (const [name, val] of Object.entries({ textMs, mediaMs, maxWaitMs })) {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
        throw new RangeError(`MessageDebouncer "${name}" must be a finite non-negative number`);
      }
    }

    this.textMs = textMs;
    this.mediaMs = mediaMs;
    this.maxWaitMs = maxWaitMs;
    this.onFlush = onFlush;
    this.onError = typeof onError === 'function' ? onError : null;

    this._buckets = new Map();
    this._disposed = false;
  }

  push(key, msg, { hasMedia = false } = {}) {
    if (this._disposed) {
      return false;
    }

    const now = Date.now();
    let bucket = this._buckets.get(key);

    if (!bucket) {
      bucket = {
        key,
        messages: [],
        hasMedia: false,
        firstReceivedAt: now,
        deadlineAt: now,
        timer: null,
      };
      this._buckets.set(key, bucket);
    }

    bucket.messages.push(msg);
    if (hasMedia) {
      bucket.hasMedia = true;
    }

    const maxDeadlineAt = bucket.firstReceivedAt + this.maxWaitMs;
    const elapsed = now - bucket.firstReceivedAt;

    if (elapsed >= this.maxWaitMs) {
      const result = this._flush(key);
      if (result && typeof result.catch === 'function') {
        result.catch((err) => this._handleAsyncError(err, key));
      }
      return true;
    }

    const remaining = Math.max(0, bucket.deadlineAt - now);
    const targetWindow = hasMedia ? this.mediaMs : this.textMs;
    const nextDelay = Math.max(remaining, targetWindow);
    const nextDeadlineAt = Math.min(now + nextDelay, maxDeadlineAt);
    const waitMs = Math.max(0, nextDeadlineAt - now);

    if (waitMs === 0 && !hasMedia) {
      const result = this._flush(key);
      if (result && typeof result.catch === 'function') {
        result.catch((err) => this._handleAsyncError(err, key));
      }
      return true;
    }

    if (bucket.timer !== null) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }

    bucket.deadlineAt = nextDeadlineAt;
    bucket.timer = setTimeout(() => {
      Promise.resolve()
        .then(() => this._flush(key))
        .catch((err) => this._handleAsyncError(err, key));
    }, Math.max(1, waitMs));

    return true;
  }

  _handleAsyncError(err, key) {
    if (this.onError) {
      this.onError(err, { key });
    } else {
      console.error('[MessageDebouncer] onFlush failed:', err);
    }
  }

  _flush(key) {
    const bucket = this._buckets.get(key);
    if (!bucket) {
      return undefined;
    }

    if (bucket.timer !== null) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this._buckets.delete(key);

    return this.onFlush({
      key: bucket.key,
      messages: bucket.messages,
      hasMedia: bucket.hasMedia,
    });
  }

  async flushAll() {
    const keys = [...this._buckets.keys()];
    const results = await Promise.allSettled(
      keys.map((key) => Promise.resolve().then(() => this._flush(key))),
    );
    const firstFailure = results.find((r) => r.status === 'rejected');
    if (firstFailure) {
      throw firstFailure.reason;
    }
    return results.map((r) => r.value);
  }

  dispose() {
    this._disposed = true;
    for (const bucket of this._buckets.values()) {
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
    }
    this._buckets.clear();
  }
}
