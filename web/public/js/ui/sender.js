// "Send a request": entry points with their presets, a small editor
// (body + headers, JSON checked), Send, the response, and saving a preset back.
import { $, $$, esc, icon } from "./dom.js";
import { checkJson, highlight } from "../core/format.js";
import { shortName } from "../core/board.js";

const GROUP = { http: "HTTP", sqs: "SQS message", sns: "Topic message", s3: "S3 file", schedule: "Schedule" };
const REASON = { 200: "OK", 201: "Created", 202: "Accepted", 204: "No Content", 301: "Moved", 302: "Found", 304: "Not Modified", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 409: "Conflict", 422: "Unprocessable", 429: "Too Many Requests", 500: "Internal Server Error", 502: "Bad Gateway", 503: "Unavailable", 504: "Gateway Timeout" };

export const badge = (ep) =>
  ep.kind === "http"
    ? { text: String(ep.method || "GET").toUpperCase(), cls: String(ep.method || "get").toLowerCase() === "get" ? "get" : "post" }
    : { text: String(ep.kind).toUpperCase(), cls: ep.kind === "sqs" ? "sqs" : ep.kind === "sns" ? "sns" : "" };

// Entry point keys by kind: CONTRACT.md item 12.
const targetOf = (ep) => {
  if (ep.kind === "http") return ep.path || "/";
  if (ep.kind === "sqs") return shortName(ep.queue || ep.id);
  if (ep.kind === "sns") return shortName(ep.topic || ep.id);
  if (ep.kind === "s3") return `${shortName(ep.bucket || ep.id)}${ep.key ? `/${ep.key}` : ""}`;
  if (ep.kind === "schedule") return `${ep.service || ep.id}${ep.schedule ? ` · ${ep.schedule}` : ""}`;
  return ep.id;
};
const sendLabel = (ep) => (ep.kind === "sqs" ? "Send to queue" : ep.kind === "sns" ? "Publish" : "Send");
const bodyText = (b) => (b === null || b === undefined ? "" : typeof b === "string" ? b : JSON.stringify(b, null, 2));

export class Sender {
  /** @param {{onSend: (req: any, ep: any) => void, onSave: (ep: any, presets: any[]) => Promise<void>}} opts */
  constructor({ onSend, onSave }) {
    this.onSend = onSend;
    this.onSave = onSave;
    this.eps = [];
    this.sel = null; // {ep, i}
    this.running = false;
    this.disabledReason = "";
    this.bind();
  }

  bind() {
    $("#edBody").addEventListener("input", () => this.validate());
    $("#edTarget").addEventListener("input", () => this.validate());
    $("#edBody").addEventListener("keydown", (e) => {
      if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        document.execCommand("insertText", false, "  ");
      }
    });
    $("#resetBtn").onclick = () => this.load();
    $("#saveBtn").onclick = () => this.save();
    $$(".etabs [data-et]").forEach(
      (b) =>
        (b.onclick = () => {
          $$(".etabs [data-et]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
          $("#edBody").hidden = b.dataset.et !== "body";
          $("#edHdrs").hidden = b.dataset.et !== "hdr";
        }),
    );
    $("#edHdrs").addEventListener("input", () => this.validate());
    $("#edHdrs").addEventListener("click", (e) => {
      const x = e.target.closest(".hx");
      if (x) {
        x.closest(".hrow-x").remove();
        this.validate();
      }
      if (e.target.closest(".hadd")) {
        e.target.closest(".hadd").insertAdjacentHTML("beforebegin", this.headerRow("", ""));
        const rows = $$("#edHdrs .hrow-x");
        rows[rows.length - 1].querySelector("input").focus();
        this.validate();
      }
    });
    $("#sendBtn").onclick = () => this.send();
    document.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !$("#pageRun").hidden && !$("#sendBtn").disabled) this.send();
    });
  }

  /** @param {any[]} eps @param {{emptyText?: string}} opts */
  setEntrypoints(eps, { emptyText = "No entry points touched by this branch." } = {}) {
    const prev = this.sel ? { id: this.sel.ep.id, name: this.sel.ep.presets[this.sel.i]?.name } : null;
    this.eps = eps || [];
    this.sel = null;
    if (prev) {
      const ep = this.eps.find((e) => e.id === prev.id);
      const i = ep ? ep.presets.findIndex((p) => p.name === prev.name) : -1;
      if (ep && i >= 0) this.sel = { ep, i };
    }
    if (!this.sel) {
      const ep = this.eps.find((e) => e.presets && e.presets.length);
      if (ep) this.sel = { ep, i: 0 };
    }
    this.emptyText = emptyText;
    this.renderList();
    this.load();
  }

  renderList() {
    const n = this.eps.reduce((a, e) => a + (e.presets || []).length, 0);
    $("#presetCount").textContent = n ? `${n} preset${n > 1 ? "s" : ""}` : "none";
    let g = "",
      h = "";
    const order = ["http", "sqs", "sns", "s3", "schedule"];
    const eps = [...this.eps].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
    for (const ep of eps) {
      (ep.presets || []).forEach((p, i) => {
        const grp = GROUP[ep.kind] || ep.kind;
        if (grp !== g) {
          g = grp;
          h += `<div class="pgroup">${esc(g)}</div>`;
        }
        const b = badge(ep);
        const on = this.sel && this.sel.ep === ep && this.sel.i === i;
        h += `<button class="preset" data-ep="${esc(ep.id)}" data-i="${i}" aria-pressed="${on}"><span class="kind ${b.cls}">${esc(b.text)}</span><span><b>${esc(p.name)}</b><em>${esc(targetOf(ep))}</em></span></button>`;
      });
    }
    $("#presets").innerHTML = h || `<div class="pgroup" style="display:block">${esc(this.emptyText)}</div>`;
    $$("#presets .preset").forEach(
      (b) =>
        (b.onclick = () => {
          this.sel = { ep: this.eps.find((e) => e.id === b.dataset.ep), i: +b.dataset.i };
          this.renderList();
          this.load();
        }),
    );
  }

  headerRow(k, v) {
    return `<div class="hrow-x"><input aria-label="Header name" value="${esc(k)}" spellcheck="false" autocomplete="off"><input aria-label="Header value" value="${esc(v)}" spellcheck="false" autocomplete="off"><button class="hx" aria-label="Remove ${esc(k || "header")}">${icon("x", "width:14px;height:14px")}</button></div>`;
  }

  /** Fill the editor from the selected preset. */
  load() {
    const has = !!this.sel;
    $("#editor").hidden = !has;
    $("#sendRow").hidden = !has;
    if (!has) return;
    const { ep, i } = this.sel;
    const p = ep.presets[i];
    const b = badge(ep);
    $("#edKind").textContent = b.text;
    $("#edKind").className = "kind " + b.cls;
    $("#edTarget").value = targetOf(ep);
    $("#edTarget").readOnly = ep.kind !== "http";
    const noBody = ep.kind === "http" && String(ep.method || "GET").toUpperCase() === "GET";
    $("#edBody").value = bodyText(p.body);
    $("#edBody").placeholder = noBody ? "GET has no body" : "{ }";
    $("#edBody").disabled = noBody;
    const hdrLabel = ep.kind === "sqs" || ep.kind === "sns" ? "Attributes" : "Headers";
    $("#hdrTab").textContent = hdrLabel;
    $("#edHdrs").innerHTML =
      Object.entries(p.headers || {})
        .map(([k, v]) => this.headerRow(k, v))
        .join("") + `<button class="hadd">${icon("plus", "width:14px;height:14px")}Add ${hdrLabel === "Headers" ? "header" : "attribute"}</button>`;
    $("#edSrc").innerHTML = ep.source ? `Preset made from <span class="mono">${esc(ep.source)}</span>` : `Preset for <span class="mono">${esc(ep.id)}</span>`;
    $("#sendLabel").textContent = sendLabel(ep);
    this.validate();
  }

  headers() {
    const out = {};
    for (const row of $$("#edHdrs .hrow-x")) {
      const [k, v] = $$("input", row).map((i) => i.value);
      if (k.trim()) out[k.trim()] = v;
    }
    return out;
  }

  /** Check the editor; returns the request or null. */
  validate() {
    if (!this.sel) return null;
    const { ep, i } = this.sel;
    const chk = checkJson($("#edBody").disabled ? "" : $("#edBody").value);
    const msg = chk.ok ? "" : /** @type {any} */ (chk).error;
    $("#edErr").textContent = msg;
    $("#edErr").classList.toggle("show", !!msg);
    const p = ep.presets[i];
    const headers = this.headers();
    const dirty = chk.ok && (JSON.stringify(chk.value ?? null) !== JSON.stringify(p.body ?? null) || JSON.stringify(headers) !== JSON.stringify(p.headers || {}));
    $("#saveBtn").hidden = !dirty;
    $("#sendBtn").disabled = !!msg || this.running || !!this.disabledReason;
    $("#sendBtn").title = this.disabledReason;
    if (!chk.ok) return null;
    const req = { entrypoint: ep.id, headers, body: chk.value };
    if (ep.kind === "http") Object.assign(req, { method: String(ep.method || "GET").toUpperCase(), path: $("#edTarget").value.trim() || ep.path });
    return req;
  }

  send() {
    if (this.running || !this.sel) return;
    const req = this.validate();
    if (!req) return;
    this.onSend(req, this.sel.ep);
  }

  async save() {
    const req = this.validate();
    if (!req) return;
    const { ep, i } = this.sel;
    const presets = ep.presets.map((p, j) => (j === i ? { name: p.name, headers: req.headers, body: req.body ?? null } : p));
    const src = $("#edSrc");
    $("#saveBtn").disabled = true;
    try {
      await this.onSave(ep, presets);
      ep.presets = presets;
      this.validate();
      $("#edSrcRow .saved")?.remove();
      $("#edSrcRow").insertAdjacentHTML("beforeend", `<span class="saved">Saved to verilizer.yaml</span>`);
      setTimeout(() => $("#edSrcRow .saved")?.remove(), 2500);
    } catch (e) {
      $("#edErr").textContent = `Couldn't save the preset. ${e.message}`;
      $("#edErr").classList.add("show");
    } finally {
      $("#saveBtn").disabled = false;
    }
    return src;
  }

  setRunning(on) {
    this.running = on;
    if (this.sel) $("#sendLabel").textContent = on ? "Running…" : sendLabel(this.sel.ep);
    this.validate();
  }

  /** Disable Send with a reason (env not ready), or "" to allow. */
  setDisabled(reason) {
    this.disabledReason = reason;
    this.validate();
  }

  hideResponse() {
    $("#resp").classList.remove("show");
  }

  /** Show what came back. kind: the entry point kind. */
  showResponse(kind, resp) {
    let code, ok, body;
    if (resp && resp.status !== undefined) {
      ok = resp.status < 400;
      code = `${resp.status} ${REASON[resp.status] || ""}`.trim();
      body = resp.body;
    } else {
      ok = true;
      code = kind === "sqs" ? "Sent to queue" : kind === "sns" ? "Published" : "Sent";
      body = resp && resp.body;
    }
    $("#respCode").className = "code" + (ok ? "" : " bad");
    $("#respCode").innerHTML = icon(ok ? "check" : "x", "width:14px;height:14px") + esc(code);
    $("#respMs").textContent = resp && resp.ms !== undefined ? `${Math.round(resp.ms)} ms` : "";
    const pre = $("#respBody");
    pre.className = "";
    pre.hidden = body === undefined || body === null || body === "";
    pre.innerHTML = pre.hidden ? "" : highlight(body);
    $("#resp").classList.add("show");
  }

  showError(message) {
    $("#respCode").className = "code bad";
    $("#respCode").innerHTML = icon("x", "width:14px;height:14px") + "Not sent";
    $("#respMs").textContent = "";
    const pre = $("#respBody");
    pre.hidden = false;
    pre.className = "plain";
    pre.textContent = message;
    $("#resp").classList.add("show");
  }
}
