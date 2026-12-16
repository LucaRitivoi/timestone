// Talking to the local timestone server. Every POST carries the x-timestone header the server requires.

async function request(path, options) {
  const res = await fetch(path, options);
  let data = null;
  try {
    data = await res.json();
  } catch {
    // not JSON
  }
  if (!res.ok) throw new Error(data?.error ?? `Request failed (${res.status})`);
  return data;
}

export const get = (path, signal) => request(path, { signal });

export const post = (path, body) =>
  request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-timestone': '1' },
    body: JSON.stringify(body),
  });

/** Live updates (server-sent events). The browser reconnects by itself if the connection drops. */
export function connectEvents(handlers) {
  const source = new EventSource('/api/events');
  const listen = (name, fn) => source.addEventListener(name, (e) => fn?.(JSON.parse(e.data)));
  listen('hello', handlers.hello);
  listen('versions', handlers.versions);
  listen('labels', handlers.labels);
  source.onopen = () => handlers.open?.();
  source.onerror = () => handlers.error?.();
  return source;
}
