// Server-sent events hub. Each signed-in browser tab holds one stream; the
// server pushes chat messages and notifications to the users they concern.
// SSE is enough here because clients only receive; they send via plain POSTs.

import { MAX_STREAMS_PER_USER } from './security.js';

export function createHub({ maxPerUser = MAX_STREAMS_PER_USER } = {}) {
  const streams = new Map(); // userId -> Set<res>

  // Returns false (and opens nothing) when the user already holds the most
  // streams allowed, so one account can't tie up the server's connections.
  function canSubscribe(userId) {
    return (streams.get(userId)?.size ?? 0) < maxPerUser;
  }

  function subscribe(userId, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    if (!streams.has(userId)) streams.set(userId, new Set());
    streams.get(userId).add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    res.on('close', () => {
      clearInterval(ping);
      const set = streams.get(userId);
      set?.delete(res);
      if (set && !set.size) streams.delete(userId);
    });
  }

  function send(userIds, event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const id of new Set(userIds)) {
      for (const res of streams.get(id) ?? []) res.write(payload);
    }
  }

  function closeAll() {
    for (const set of streams.values()) for (const res of set) res.end();
    streams.clear();
  }

  return { subscribe, canSubscribe, send, closeAll };
}
