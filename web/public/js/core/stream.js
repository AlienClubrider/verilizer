// Live events over Server-Sent Events, read with fetch so a reconnect can send
// Last-Event-ID itself. The network call is injected so tests run without one.

/**
 * Split an SSE byte stream into events. Feed text chunks; complete events come out.
 * @returns {{push(chunk: string): {id: string|null, data: string}[]}}
 */
export function sseParser() {
  let buf = "";
  let id = null;
  let data = [];
  return {
    push(chunk) {
      buf += chunk;
      const out = [];
      let nl;
      while ((nl = buf.search(/\r\n|\n|\r/)) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + (buf.startsWith("\r\n", nl) ? 2 : 1));
        if (line === "") {
          if (data.length) out.push({ id, data: data.join("\n") });
          data = [];
          continue;
        }
        if (line.startsWith(":")) continue;
        const c = line.indexOf(":");
        const field = c < 0 ? line : line.slice(0, c);
        let value = c < 0 ? "" : line.slice(c + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "data") data.push(value);
        else if (field === "id") id = value;
      }
      return out;
    },
  };
}

/**
 * Keep a live connection to an env's events. Reconnects with backoff and asks
 * the server to replay after the last id it saw; never hands the same id twice.
 * @param {{url: string, onEvent: (ev: any) => void, onState?: (s: "live"|"reconnecting"|"closed") => void,
 *          fetchImpl?: typeof fetch, retryMs?: number[]}} opts
 */
export function openStream({ url, onEvent, onState = () => {}, fetchImpl = (u, i) => fetch(u, i), retryMs = [500, 1000, 2000, 4000] }) {
  let lastId = null;
  let stopped = false;
  let tries = 0;
  let ctrl = null;
  let timer = null;

  const deliver = (raw) => {
    let ev;
    try {
      ev = JSON.parse(raw.data);
    } catch {
      return;
    }
    const id = ev.id ?? (raw.id !== null && raw.id !== "" ? Number(raw.id) : null);
    if (id !== null && lastId !== null && Number(id) <= lastId) return; // replayed twice
    if (id !== null) {
      lastId = Number(id);
      ev.id = lastId;
    }
    onEvent(ev);
  };

  async function connect() {
    if (stopped) return;
    ctrl = new AbortController();
    const headers = { Accept: "text/event-stream" };
    if (lastId !== null) headers["Last-Event-ID"] = String(lastId);
    try {
      const res = await fetchImpl(url, { headers, signal: ctrl.signal, cache: "no-store" });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      tries = 0;
      onState("live");
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      const parser = sseParser();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const raw of parser.push(dec.decode(value, { stream: true }))) deliver(raw);
      }
    } catch {
      /* dropped or refused: fall through to retry */
    }
    if (stopped) return;
    onState("reconnecting");
    const wait = retryMs[Math.min(tries++, retryMs.length - 1)];
    timer = setTimeout(connect, wait);
  }

  connect();
  return {
    close() {
      stopped = true;
      clearTimeout(timer);
      if (ctrl) ctrl.abort();
      onState("closed");
    },
    get lastId() {
      return lastId;
    },
  };
}
