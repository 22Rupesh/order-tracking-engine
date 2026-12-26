import http from 'node:http';

function parseFrame(frame, state) {
  const lines = frame.split('\n');
  let id = null;
  let event = 'message';
  const dataLines = [];
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') continue;
    if (line.startsWith(':')) {
      state.comments.push(line.slice(1).trim());
      continue;
    }
    const idx = line.indexOf(':');
    const field = idx === -1 ? line : line.slice(0, idx);
    let value = idx === -1 ? '' : line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0 && id === null && event === 'message') return;
  const rawData = dataLines.join('\n');
  let data = rawData;
  try {
    data = rawData === '' ? null : JSON.parse(rawData);
  } catch {
    /* keep raw text */
  }
  state.events.push({ id, event, data, raw: frame });
}

/**
 * Minimal SSE client for integration tests (real HTTP streaming).
 * Returns handles to wait for named events/comments and to close the stream.
 */
export function openSse(url, { token, queryToken = false, headers = {}, timeoutMs = 10000 } = {}) {
  const target = new URL(url);
  if (queryToken && token) target.searchParams.set('token', token);
  const reqHeaders = {
    Accept: 'text/event-stream',
    ...headers,
  };
  if (token && !queryToken && !reqHeaders.Authorization) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }

  const state = {
    status: null,
    headers: null,
    body: '',
    events: [],
    comments: [],
    ended: false,
    error: null,
  };

  let req = null;
  let response = null;
  let closedByClient = false;

  const ready = new Promise((resolve, reject) => {
    req = http.get(target, { headers: reqHeaders }, (res) => {
      response = res;
      state.status = res.statusCode;
      state.headers = res.headers;
      res.setEncoding('utf8');
      if (res.statusCode !== 200) {
        res.on('data', (chunk) => {
          state.body += chunk;
        });
        res.on('end', () => {
          state.ended = true;
          resolve(state);
        });
        return;
      }
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (frame.trim() !== '') parseFrame(frame, state);
        }
      });
      res.on('end', () => {
        state.ended = true;
      });
      res.on('error', (err) => {
        state.error = err;
      });
      resolve(state);
    });
    req.on('error', (err) => {
      state.error = err;
      state.ended = true;
      if (!closedByClient) reject(err);
    });
  });

  const findEvent = (eventName, predicate = () => true) =>
    state.events.find((ev) => ev.event === eventName && predicate(ev));

  async function waitForEvent(eventName, predicate = () => true, timeout = timeoutMs) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeout) {
      const found = findEvent(eventName, predicate);
      if (found) return found;
      if (state.ended && state.status !== 200) {
        throw new Error(`SSE stream ended with status ${state.status}: ${state.body}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(
      `Timed out waiting for SSE event "${eventName}". Seen: ${JSON.stringify(
        state.events.map((e) => ({ id: e.id, event: e.event }))
      )} comments=${JSON.stringify(state.comments)}`
    );
  }

  async function waitForComment(text, timeout = timeoutMs) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeout) {
      if (state.comments.includes(text)) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(
      `Timed out waiting for SSE comment "${text}". Comments: ${JSON.stringify(state.comments)}`
    );
  }

  function close() {
    closedByClient = true;
    try {
      req?.destroy();
      response?.destroy();
    } catch {
      /* ignore */
    }
  }

  return {
    ready,
    state,
    waitForEvent,
    waitForComment,
    countEvents: (eventName, predicate = () => true) =>
      state.events.filter((ev) => ev.event === eventName && predicate(ev)).length,
    close,
  };
}
