// The grid of boxes below the run path: one per service (logs), database
// (live tables), queue and topic (message lane + history). Renders a Board.
import { $, $$, esc, icon, frame, sleep, reduceMotion, isPhone } from "./dom.js";
import { clock, duration, highlight, cellText, plural, shortId } from "../core/format.js";
import { shortName } from "../core/board.js";

const boxId = (name) => "box-" + String(name).replace(/[^\w-]/g, "-");
const STATUS_WORD = { ready: "up", starting: "starting", failed: "failed", stopped: "stopped" };
const dotClass = (s) => (s === "ready" ? "" : s === "starting" ? "busy" : s === "failed" ? "fail" : "off");
const statusChip = (s) => `<span class="env"><span class="dot ${dotClass(s)}"></span>${esc(STATUS_WORD[s] || s || "unknown")}</span>`;
const LEVELS = { warning: "warn", fatal: "error", critical: "error", err: "error", trace: "debug" };
const PILL_COLS = /^(status|state)$/i;

function logRow(e, isNew) {
  const lv = LEVELS[String(e.level || "info").toLowerCase()] || String(e.level || "info").toLowerCase();
  const fields = e.fields || {};
  const fmt = e.format || "text";
  const kv =
    `<span class="kvs">` +
    Object.entries(fields)
      .slice(0, 4)
      .map(([k, v]) => `<span class="kv"><i>${esc(k)}</i> <b>${esc(cellText(v))}</b></span>`)
      .join("") +
    `<span class="fmt">${esc(fmt)}</span></span>`;
  let detail;
  if (fmt === "json") {
    let full;
    try {
      full = JSON.parse(e.raw);
    } catch {
      full = { level: e.level, msg: e.message, ...fields };
    }
    detail = highlight(full);
  } else if (fmt === "logfmt") detail = highlight({ level: e.level, msg: e.message, ...fields });
  else detail = esc(e.raw ?? e.message);
  return `<div class="log ${esc(lv)}${isNew ? " new" : ""}" tabindex="0" role="button" aria-expanded="false"><span class="ts">${clock(e.ts)}</span><span class="lv">${esc(lv.toUpperCase())}</span><span class="msg">${esc(e.message ?? e.raw ?? "")}${kv}</span><pre hidden>${detail}</pre></div>`;
}

function cell(col, v) {
  if (PILL_COLS.test(col) && v !== null && v !== undefined && v !== "") return `<span class="st">${esc(v)}</span>`;
  return esc(cellText(v));
}

export class GridView {
  constructor() {
    this.board = null;
    this.live = true;
    this.phoneTab = null;
    this.dbView = new Map(); // db -> {table, follow}
    this.open = new Set(); // expanded history rows
    this.tokens = new Map();
    this.bind();
  }

  bind() {
    const grid = $("#grid");
    grid.addEventListener("click", (e) => {
      const t = e.target;
      const log = t.closest(".log");
      if (log && !t.closest("pre")) {
        const pre = log.querySelector("pre");
        pre.hidden = !pre.hidden;
        log.setAttribute("aria-expanded", String(!pre.hidden));
        return;
      }
      const h = t.closest(".hrow");
      if (h) {
        const d = h.nextElementSibling;
        d.hidden = !d.hidden;
        h.setAttribute("aria-expanded", String(!d.hidden));
        const k = h.dataset.key;
        d.hidden ? this.open.delete(k) : this.open.add(k);
        return;
      }
      const clr = t.closest(".clr");
      if (clr) {
        this.board.logs.set(clr.dataset.name, []);
        this.renderLogs(clr.dataset.name);
        return;
      }
      const tab = t.closest("[data-table]");
      if (tab) {
        const box = tab.closest(".box");
        this.view(box.dataset.name).table = tab.dataset.table;
        this.renderDb(box.dataset.name);
        return;
      }
      const sw = t.closest(".sw");
      if (sw) {
        const v = this.view(sw.closest(".box").dataset.name);
        v.follow = !v.follow;
        sw.setAttribute("aria-checked", String(v.follow));
      }
    });
    grid.addEventListener("keydown", (e) => {
      const r = e.target.closest && e.target.closest(".log");
      if (r && (e.key === "Enter" || e.key === " ") && e.target === r) {
        e.preventDefault();
        r.click();
      }
    });
  }

  view(db) {
    if (!this.dbView.has(db)) this.dbView.set(db, { table: null, follow: true });
    return this.dbView.get(db);
  }

  /** Boxes in order: services, databases, queues, topics. */
  boxes(board) {
    /** @type {any[]} */
    const out = [];
    for (const s of board.services.values()) out.push({ kind: "svc", name: s.name, group: "svc" });
    for (const name of board.dbs.keys()) out.push({ kind: "db", name, group: "db" });
    for (const name of board.queues.keys()) out.push({ kind: board.isTopic(name) ? "topic" : "queue", name, group: "q" });
    // An odd box at the end of a two-column group takes the full width.
    for (const g of ["svc", "q"]) {
      const list = out.filter((b) => b.group === g);
      if (list.length % 2 === 1) list[list.length - 1].wide = true;
    }
    for (const b of out) if (b.group === "db") b.wide = true;
    return out;
  }

  render(board, { live }) {
    this.board = board;
    this.live = live;
    this.tokens.clear();
    const boxes = this.boxes(board);
    if (!boxes.length) {
      $("#grid").innerHTML = "";
      $("#stabs").innerHTML = "";
      return;
    }
    if (!boxes.some((b) => b.name === this.phoneTab)) this.phoneTab = boxes[0].name;
    $("#grid").innerHTML = boxes.map((b) => this.boxHTML(b)).join("");
    $("#stabs").innerHTML = boxes
      .map((b) => `<button role="tab" data-name="${esc(b.name)}" aria-selected="${b.name === this.phoneTab}">${esc(this.title(b))}<span class="act"></span></button>`)
      .join("");
    $$("#stabs button").forEach((b) => (b.onclick = () => this.setPhoneTab(b.dataset.name)));
    for (const b of boxes) {
      if (b.kind === "svc") this.renderLogs(b.name);
      else if (b.kind === "db") this.renderDb(b.name);
      else this.renderQueue(b.name);
    }
  }

  title(b) {
    return b.kind === "svc" ? b.name : shortName(b.name);
  }

  boxHTML(b) {
    const board = this.board;
    const id = boxId(b.name);
    let ic = "server",
      tag = "",
      meta = "",
      inner = "";
    if (b.kind === "svc") {
      const s = board.services.get(b.name);
      tag = s.port ? `http :${s.port}` : "background";
      meta = `<span class="st-chip">${statusChip(s.status)}</span><span class="cnt"></span><button class="iconbtn clr" data-name="${esc(b.name)}" aria-label="Clear ${esc(b.name)} logs" title="Clear">${icon("clear", "width:15px;height:15px")}</button>`;
      inner = `<div class="logs" role="log"></div>`;
    } else {
      const r = board.resources.get(b.name) || { type: b.kind, status: "ready" };
      meta = `<span class="st-chip">${statusChip(r.status)}</span>`;
      tag = r.type || b.kind;
      if (b.kind === "db") {
        ic = "db";
        inner = `<div class="dbtabs" role="tablist"></div><div class="tbl"></div><div class="tblfoot"></div>`;
      } else if (b.kind === "queue") {
        ic = "inbox";
        const from = (r.producers && r.producers[0]) || "sender";
        const to = (r.consumers && r.consumers[0]) || "consumer";
        inner = `<div class="lane"><div class="track"></div><div class="end l"><span>from</span><b>${esc(from)}</b></div><div class="mid">waiting</div><div class="end r"><span>to</span><b>${esc(to)}</b></div></div>
          <div class="qstats"><span>In queue <b class="q-in">0</b></span><span>In flight <b class="q-fl">0</b></span><span>Dead-letter <b class="q-dl">0</b></span></div>
          <div class="hist-h"><span>Passed through</span><span class="q-count"></span></div><div class="hist"></div>`;
      } else {
        ic = "radio";
        const subs = (r.subscribers || []).slice(0, 3);
        const n = Math.max(subs.length, 1);
        const tracks = Array.from({ length: n }, (_, i) => `<div class="track" style="top:${((i + 1) / (n + 1)) * 100}%"></div>`).join("");
        inner = `<div class="lane topic">${tracks}<div class="end l"><span>from</span><b>publisher</b></div><div class="end r">${(subs.length ? subs : ["subscribers"]).map((s) => `<b title="${esc(s)}">${esc(s.replace(/^queue\./, ""))}</b>`).join("")}</div></div>
          <div class="qstats"><span>Subscribers <b>${(r.subscribers || []).length}</b></span><span>Failed deliveries <b class="q-dl">0</b></span></div>
          <div class="hist-h"><span>Published</span><span class="q-count"></span></div><div class="hist"></div>`;
      }
    }
    return `<section class="box${b.wide ? " wide" : ""}${b.name === this.phoneTab ? " cur" : ""}" data-name="${esc(b.name)}" data-kind="${b.kind}" id="${id}" aria-label="${esc(this.title(b))}"><div class="box-h"><span class="ic">${icon(ic)}</span><h3>${esc(this.title(b))}</h3><span class="tag">${esc(tag)}</span><span class="meta">${meta}</span></div>${inner}</section>`;
  }

  /** @returns {any} */
  box(name) {
    return document.getElementById(boxId(name));
  }

  /** Update every box's status chip (after a service event or env refresh). */
  renderStatus() {
    if (!this.board) return;
    for (const el of $$("#grid .box")) {
      const name = el.dataset.name;
      const s = this.board.services.get(name) || this.board.resources.get(name);
      if (s) $(".st-chip", el).innerHTML = statusChip(s.status);
      if (el.dataset.kind === "svc" && ((s && s.status === "failed") || el.querySelector(".box-msg"))) this.renderLogs(name);
    }
  }

  // ---------- logs ----------
  renderLogs(name) {
    const el = this.box(name);
    if (!el) return;
    const list = this.board.logs.get(name) || [];
    const s = this.board.services.get(name) || {};
    const logs = $(".logs", el);
    let html = list.map((e) => logRow(e, false)).join("");
    if (s.status === "failed") html = `<div class="box-msg bad">${esc(s.reason || "This service failed to start.")}</div>` + html;
    else if (s && s.status === "skipped" && !list.length) html = `<div class="box-msg">Not started: ${esc(s.reason || "this branch doesn't touch it")}.</div>`;
    else if (!list.length) html = `<div class="box-msg">${this.live ? "No log lines yet." : "No log lines in this run."}</div>`;
    logs.innerHTML = html;
    logs.scrollTop = logs.scrollHeight;
    $(".cnt", el).textContent = plural(list.length, "line");
  }

  appendLog(name, entry) {
    const el = this.box(name);
    if (!el) return;
    const logs = $(".logs", el);
    const list = this.board.logs.get(name) || [];
    // Out of order (a replay) or trimmed: redraw instead of appending.
    if (list[list.length - 1] !== entry || logs.querySelector(".box-msg")) return this.renderLogs(name);
    const stick = logs.scrollHeight - logs.scrollTop - logs.clientHeight < 40;
    logs.insertAdjacentHTML("beforeend", logRow(entry, true));
    while (logs.children.length > list.length) logs.firstElementChild.remove();
    const row = logs.lastElementChild;
    setTimeout(() => row.classList.remove("new"), 700);
    if (stick) logs.scrollTop = logs.scrollHeight;
    $(".cnt", el).textContent = plural(list.length, "line");
  }

  // ---------- database ----------
  renderDb(name) {
    const el = this.box(name);
    if (!el) return;
    const db = this.board.db(name);
    const v = this.view(name);
    if (!v.table || !db.tables.has(v.table)) v.table = db.order[0] || null;
    const res = this.board.resources.get(name);
    const tabs = db.order
      .map((n) => {
        const t = db.tables.get(n);
        const c = t.ins + t.upd + t.del;
        return `<button role="tab" data-table="${esc(n)}" aria-selected="${n === v.table}">${esc(n)}${c ? `<span class="chg">${c}</span>` : ""}</button>`;
      })
      .join("");
    $(".dbtabs", el).innerHTML =
      !db.order.length || (res && res.status === "failed") ? "" : tabs + `<div class="follow"><label><span class="lbl">Follow changes</span><button class="sw" role="switch" aria-checked="${v.follow}" aria-label="Follow changes"></button></label></div>`;
    const tbl = $(".tbl", el);
    const t = v.table && db.tables.get(v.table);
    if (res && res.status === "failed") tbl.innerHTML = `<div class="box-msg bad">${esc(res.reason || "This database failed to start.")}</div>`;
    else if (!t) tbl.innerHTML = `<div class="box-msg">${this.live ? "No tables yet." : "This run changed no rows."}</div>`;
    else if (!t.rows.length) tbl.innerHTML = `<div class="box-msg">${this.live ? "This table is empty." : "No rows changed in this table."}</div>`;
    else {
      const cols = t.columns.length ? t.columns : Object.keys(t.rows[0].row).map((c) => ({ name: c, type: "" }));
      const showWas = !this.live;
      tbl.innerHTML = `<table><thead><tr><th class="g"></th>${cols
        .map((c) => `<th>${esc(c.name)}${c.type ? `<small>${esc(c.type)}</small>` : ""}</th>`)
        .join("")}</tr></thead><tbody>${t.rows
        .map(
          (r) =>
            `<tr data-key="${esc(r.key)}" class="${r.mark === "new" ? "is-new" : r.mark === "chg" ? "is-chg" : ""}"><td class="g"><span class="mk"></span></td>${cols
              .map((c) => {
                const was = showWas && c.name in r.was ? `<span class="was">${esc(cellText(r.was[c.name]))}</span>` : "";
                return `<td data-col="${esc(c.name)}"${was ? ` title="was ${esc(cellText(r.was[c.name]))}"` : ""}>${was}${cell(c.name, r.row[c.name])}</td>`;
              })
              .join("")}</tr>`,
        )
        .join("")}</tbody></table>`;
    }
    const tot = this.board.dbTotals(name);
    const label = this.live ? "This run" : "That run";
    $(".tblfoot", el).innerHTML = `<span>${t ? plural(t.rows.length, "row") : "0 rows"}</span><span>${label}: <b>${tot.ins} inserted</b> · <b>${tot.upd} updated</b>${tot.del ? ` · <b>${tot.del} deleted</b>` : ""}</span>`;
  }

  dbChange(ch) {
    const el = this.box(ch.resource);
    if (!el) return;
    const v = this.view(ch.resource);
    if (v.follow) v.table = ch.table;
    this.renderDb(ch.resource);
    if (v.table !== ch.table || !this.live) return;
    const tr = $$("tbody tr", el).find((r) => r.dataset.key === ch.key);
    if (!tr) return;
    const hold = reduceMotion() ? 2000 : 900;
    if (ch.op === "insert") {
      tr.classList.add("flash");
      frame().then(() => setTimeout(() => tr.classList.remove("flash"), hold));
    } else if (ch.op === "update") {
      for (const c of ch.changed || []) {
        const td = [...tr.children].find((x) => x.dataset.col === c);
        if (!td) continue;
        const now = td.innerHTML;
        if (c in (ch.was || {})) {
          td.innerHTML = `<span class="was">${esc(cellText(ch.was[c]))}</span>${now}`;
          td.title = `was ${cellText(ch.was[c])}`;
        }
        td.classList.add("flash");
        setTimeout(() => {
          td.classList.remove("flash");
          setTimeout(() => td.isConnected && (td.innerHTML = now), 2200);
        }, hold + 100);
      }
    }
    if (isPhone()) return;
    tr.scrollIntoView({ block: "nearest" });
  }

  // ---------- queues and topics ----------
  renderQueue(name) {
    const el = this.box(name);
    if (!el) return;
    const topic = this.board.isTopic(name);
    const st = this.board.queueStats(name);
    if (!topic) {
      $(".q-in", el).textContent = st.inQueue;
      $(".q-fl", el).textContent = st.inFlight;
    }
    $(".q-dl", el).textContent = st.dead;
    const msgs = this.board.messages(name);
    const r = this.board.resources.get(name) || {};
    const subs = (r.subscribers || []).length;
    $(".q-count", el).textContent = msgs.length ? `${plural(msgs.length, topic ? "event" : "message")} · tap to see content` : "";
    const hist = $(".hist", el);
    if (!msgs.length) {
      hist.innerHTML = `<div class="box-msg">${this.live ? (topic ? "Nothing published yet." : "No messages yet.") : "No messages in this run."}</div>`;
      return;
    }
    hist.innerHTML = msgs
      .map((m) => {
        const key = `${name}|${m.messageId}`;
        const open = this.open.has(key);
        let pill, sub;
        if (topic) {
          pill = m.state === "dead" ? `<span class="pill red">failed</span>` : `<span class="pill">→ ${subs || esc(m.attributes.Delivered || 0)} delivered</span>`;
          sub = shortId(m.messageId);
        } else {
          pill =
            m.state === "deleted"
              ? `<span class="pill">delivered</span>`
              : m.state === "dead"
                ? `<span class="pill red">dead-letter</span>`
                : m.state === "received"
                  ? `<span class="pill grey">in flight</span>`
                  : `<span class="pill grey">in queue</span>`;
          sub = m.at.received ? `${duration(m.at.received - m.at.arrived)} in queue` : shortId(m.messageId);
        }
        const times = Object.entries(m.at).map(([k, t]) => [k[0].toUpperCase() + k.slice(1), clock(t)]);
        const dl = [...Object.entries(m.attributes || {}), ...times].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(cellText(v))}</dd>`).join("");
        const fresh = this.live && Date.now() - m.firstTs < 1500 ? " fresh" : "";
        return `<button class="hrow${fresh}" data-key="${esc(key)}" aria-expanded="${open}"><span class="ts">${clock(m.firstTs)}</span><span class="ty">${esc(m.name)}<small>${esc(sub)}</small></span>${pill}</button>
          <div class="hdet"${open ? "" : " hidden"}><dl>${dl}</dl><pre>${m.body === undefined ? "(no body)" : highlight(m.body)}</pre></div>`;
      })
      .join("");
    setTimeout(() => hist.querySelectorAll(".fresh").forEach((r) => r.classList.remove("fresh")), 1200);
  }

  /** Move a message token along the lane: arrive -> wait in queue -> leave. */
  animateQueue(ch) {
    const el = this.box(ch.resource);
    if (!el || !this.live) return;
    const lane = $(".lane", el);
    const key = `${ch.resource}|${ch.message.messageId}`;
    const label = esc(ch.message.name);
    const topic = this.board.isTopic(ch.resource);
    if (ch.state === "arrived") {
      if (topic) return void this.fan(lane, label);
      const t = document.createElement("div");
      t.className = "tok";
      t.innerHTML = label;
      lane.appendChild(t);
      const chain = frame().then(async () => {
        t.classList.add("in");
        t.style.left = "50%";
        await sleep(700);
      });
      this.tokens.set(key, { el: t, chain });
      return;
    }
    const tok = this.tokens.get(key);
    if (!tok) return;
    tok.chain = tok.chain.then(async () => {
      if (ch.state === "received") {
        t2(tok.el, isPhone() ? "calc(100% - 64px)" : "calc(100% - 84px)");
        await sleep(600);
      } else {
        if (ch.state === "dead") tok.el.style.background = "var(--red-text)";
        if (!tok.el.style.left.startsWith("calc")) {
          t2(tok.el, isPhone() ? "calc(100% - 64px)" : "calc(100% - 84px)");
          await sleep(500);
        }
        tok.el.classList.remove("in");
        await sleep(350);
        tok.el.remove();
        this.tokens.delete(key);
      }
    });
    function t2(node, left) {
      node.style.left = left;
    }
  }

  async fan(lane, label) {
    const tracks = $$(".track", lane);
    const right = isPhone() ? "calc(100% - 96px)" : "calc(100% - 118px)";
    const t = document.createElement("div");
    t.className = "tok";
    t.innerHTML = label;
    lane.appendChild(t);
    await frame();
    t.classList.add("in");
    t.style.left = "45%";
    await sleep(650);
    const copies = tracks.slice(1).map(() => {
      const c = document.createElement("div");
      c.className = "tok in";
      c.innerHTML = label;
      c.style.left = "45%";
      lane.appendChild(c);
      return c;
    });
    await frame();
    [t, ...copies].forEach((node, i) => {
      node.style.top = tracks[i] ? tracks[i].style.top : "50%";
      node.style.left = right;
    });
    await sleep(650);
    [t, ...copies].forEach((n) => n.classList.remove("in"));
    await sleep(350);
    [t, ...copies].forEach((n) => n.remove());
  }

  // ---------- phone tabs + activity ----------
  setPhoneTab(name) {
    this.phoneTab = name;
    $$("#stabs button").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.name === name));
      if (b.dataset.name === name) b.classList.remove("has-act");
    });
    $$("#grid .box").forEach((b) => b.classList.toggle("cur", b.dataset.name === name));
  }

  activity(name) {
    const tab = $$("#stabs button").find((b) => b.dataset.name === name);
    if (tab && name !== this.phoneTab) tab.classList.add("has-act");
    const box = this.box(name);
    if (box) {
      box.classList.add("ping");
      clearTimeout(box._p);
      box._p = setTimeout(() => box.classList.remove("ping"), 900);
    }
  }

  /** Bring a box into view (run path step click). */
  focus(name) {
    if (!this.box(name)) return;
    if (isPhone()) {
      this.setPhoneTab(name);
      $("#stabs").scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
    } else {
      this.box(name).scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "center" });
      this.activity(name);
    }
  }

  /** Apply a Board change to the screen (live only). */
  change(ch) {
    if (!ch || !this.board) return;
    if (ch.type === "log") {
      this.appendLog(ch.service, ch.entry);
      this.activity(ch.service);
    } else if (ch.type === "db") {
      this.dbChange(ch);
      this.activity(ch.resource);
    } else if (ch.type === "queue") {
      this.renderQueue(ch.resource);
      this.animateQueue(ch);
      this.activity(ch.resource);
    } else if (ch.type === "service") {
      if (!this.box(ch.name)) this.render(this.board, { live: this.live });
      else this.renderStatus();
    } else if (ch.type === "run" && ch.state === "started") {
      for (const name of this.board.dbs.keys()) this.renderDb(name);
    }
  }
}
