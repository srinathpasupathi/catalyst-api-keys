'use strict';
// Two fixed window limiters with the same interface:
//   hit(id, limit, windowSeconds) -> { allowed, remaining, resetAt }   (resetAt in epoch seconds)
// The README compares them. Use the Data Store one unless being wrong is fine.

function windowOf(id, windowSeconds, nowMs) {
  const start = Math.floor(nowMs / 1000 / windowSeconds) * windowSeconds;
  return { key: `${id}.${windowSeconds}.${start}`, end: start + windowSeconds };
}

// Count first, then decide on the number that comes back:
//   SET hits = hits + 1 WHERE window_key = '...' AND hits < limit   -> allowed if the new hits <= limit
// Each request gets its own number, so no two of them can both be the last one allowed.
// A changed row alone proves nothing: under parallel load the WHERE lets more updates through than the limit.
//
// The SDK may send a write twice after a lost connection. Then one request takes two or three places,
// or is refused although it got the last place. Both errors refuse too much. Neither lets too much in.
function createDatastoreLimiter(store, { now = Date.now } = {}) {
  return {
    async hit(id, limit, windowSeconds) {
      const { key, end } = windowOf(id, windowSeconds, now());
      const full = { allowed: false, remaining: 0, resetAt: end };
      const allowed = (hits) => ({ allowed: true, remaining: limit - hits, resetAt: end });
      for (let attempt = 0; attempt < 3; attempt++) {
        const hits = await store.addHit(key, limit);
        if (hits !== null) return hits <= limit ? allowed(hits) : full;
        // Nothing changed: the window is full, or it has no row yet.
        const current = await store.getHits(key);
        if (current !== null && current >= limit) return full;
        // The unique column lets one request create the row. The others go round again and count on it.
        if (current === null && await store.insertWindow(key, end)) return allowed(1);
      }
      throw new Error('Could not count the request');
    },
  };
}

// Read, add one, write. Catalyst Cache has no increment in the SDK, so two requests that read the same
// number both write the same next number, and one of them is never counted.
// Under parallel load this lets through MORE than the limit.
function createCacheLimiter(store, { now = Date.now } = {}) {
  return {
    async hit(id, limit, windowSeconds) {
      const { key, end } = windowOf(id, windowSeconds, now());
      const hits = Number(await store.readCounter(key)) || 0;
      if (hits >= limit) return { allowed: false, remaining: 0, resetAt: end };
      // Cache expiry is in whole hours. The window start is part of the key, so an old counter is never reused.
      await store.writeCounter(key, String(hits + 1), Math.ceil(windowSeconds / 3600) + 1);
      return { allowed: true, remaining: limit - hits - 1, resetAt: end };
    },
  };
}

module.exports = { createDatastoreLimiter, createCacheLimiter };
