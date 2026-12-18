// Pure text helpers shared by every view. No DOM.

/** Escape text for innerHTML. */
export const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Accept ms since epoch or an ISO string. */
export const toMs = (ts) => (typeof ts === "number" ? ts : ts ? Date.parse(ts) : Date.now());

/** 14:32:05.120 in local time. */
export function clock(ts) {
  const d = new Date(toMs(ts));
  const p = (n, l = 2) => String(n).padStart(l, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** "612 ms" under a second, "1.24 s" above. */
export function duration(ms) {
  if (ms == null || Number.isNaN(ms)) return "";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Syntax-highlighted, escaped JSON for a <pre>. */
export function highlight(value) {
  const s = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "";
  return esc(s).replace(
    /(&quot;(?:[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/g,
    (m, str, colon, bool, num) => {
      if (str) return colon ? `<span class="k">${str}</span>${colon}` : `<span class="s">${str}</span>`;
      if (bool) return `<span class="b">${bool}</span>`;
      return `<span class="n">${num}</span>`;
    },
  );
}

/**
 * Check an editor's JSON text. Empty text is allowed (no body).
 * @returns {{ok: true, value: any} | {ok: false, error: string}}
 */
export function checkJson(text) {
  if (!text.trim()) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (e) {
    const msg = String(e.message);
    let line = null;
    const pos = msg.match(/position (\d+)/);
    const ln = msg.match(/line (\d+)/);
    if (ln) line = +ln[1];
    else if (pos) line = text.slice(0, +pos[1]).split("\n").length;
    return {
      ok: false,
      error: line ? `That JSON doesn't parse (line ${line}). Fix it or press Reset.` : "That JSON doesn't parse. Fix it or press Reset.",
    };
  }
}

/** Short, readable one-line value for a table cell or a field chip. */
export function cellText(v) {
  if (v === null || v === undefined) return "—";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** A message's display name: its type/event field, else a fallback. */
export function messageName(body, attributes) {
  const b = body && typeof body === "object" ? body : null;
  return (b && (b.type || b.event || b.eventType)) || (attributes && (attributes.type || attributes.event_type)) || "message";
}

/** Shorten long ids like a UUID to 6f1e…b20c. */
export const shortId = (id) => {
  const s = String(id ?? "");
  return s.length > 12 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s;
};
