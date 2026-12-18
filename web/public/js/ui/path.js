// The run path box: status line, the steps a request took, and run history.
import { $, $$, esc, icon } from "./dom.js";
import { clock, duration } from "../core/format.js";

const EMPTY = `<span class="empty">The route your request takes through the services shows up here.</span>`;

export class PathView {
  /** @param {{onStep: (box: string) => void, onPickRun: (runId: string) => void, onLive: () => void, onOpenRuns: () => void}} opts */
  constructor({ onStep, onPickRun, onLive, onOpenRuns }) {
    this.onStep = onStep;
    this.onPickRun = onPickRun;
    this.onLive = onLive;
    this.onOpenRuns = onOpenRuns;
    this.runs = [];
    this.viewing = null;
    $("#runsBtn").onclick = (e) => {
      e.stopPropagation();
      this.togglePop();
    };
    document.addEventListener("click", (e) => {
      if (!(e.target instanceof Element) || !e.target.closest(".runs")) this.togglePop(false);
    });
    document.addEventListener("keydown", (e) => e.key === "Escape" && this.togglePop(false));
    $("#steps").addEventListener("click", (e) => {
      const b = e.target.closest(".step");
      if (b && b.dataset.box) this.onStep(b.dataset.box);
    });
  }

  togglePop(open) {
    const p = $("#runsPop");
    open = open === undefined ? !p.classList.contains("open") : open;
    if (open && !p.classList.contains("open")) this.onOpenRuns();
    p.classList.toggle("open", open);
    $("#runsBtn").setAttribute("aria-expanded", String(open));
  }

  /** state: "" ready/finished, "busy", "off", "fail" */
  setStatus(state, text) {
    const s = $("#status");
    s.classList.toggle("bad", state === "fail");
    s.innerHTML = `<span class="dot ${state}"></span>${esc(text)}`;
  }

  /** One action button next to the status (Start, Try again), or none. */
  setAction(label, iconName, fn) {
    const el = $("#pathAct");
    if (!label) {
      el.innerHTML = "";
      return;
    }
    el.innerHTML = `<button class="ghost sm" id="pathActBtn">${icon(iconName)}${esc(label)}</button>`;
    $("#pathActBtn").onclick = fn;
  }

  stepHTML(s, live) {
    return `<button class="step ${live ? "live" : "ok"}"${s.box ? ` data-box="${esc(s.box)}"` : ""}>${icon(s.icon, "width:14px;height:14px")}<span>${esc(s.label)}</span><span class="ms">+${Math.round(s.ms)} ms</span></button>`;
  }

  renderSteps(run) {
    const st = $("#steps");
    if (!run || !run.steps.length) {
      st.innerHTML = run && !run.endTs ? "" : EMPTY;
      return;
    }
    const running = !run.endTs;
    st.innerHTML = run.steps.map((s, i) => (i ? `<span class="arrow"></span>` : "") + this.stepHTML(s, running && i === run.steps.length - 1)).join("");
  }

  addStep(s) {
    const st = $("#steps");
    if (st.querySelector(".empty")) st.innerHTML = "";
    const prev = st.querySelector(".step.live");
    if (prev) {
      prev.classList.remove("live");
      prev.classList.add("ok");
    }
    if (st.children.length) st.insertAdjacentHTML("beforeend", `<span class="arrow"></span>`);
    st.insertAdjacentHTML("beforeend", this.stepHTML(s, true));
    st.scrollLeft = st.scrollWidth;
  }

  finishSteps() {
    $$("#steps .step.live").forEach((b) => {
      b.classList.remove("live");
      b.classList.add("ok");
    });
  }

  /** Runs oldest first; numbered from 1. */
  setRuns(runs) {
    this.runs = [...runs].sort((a, b) => a.startedAt - b.startedAt);
    const items = this.runs
      .map((r, i) => ({ r, n: i + 1 }))
      .reverse()
      .map(
        ({ r, n }) =>
          `<button class="rrow" role="option" data-run="${esc(r.runId)}" aria-selected="${this.viewing === r.runId}"><b>Run ${n} · ${esc(r.entrypoint)}</b><span class="rt">${r.finishedAt ? duration(r.finishedAt - r.startedAt) : "running"}</span><span>${clock(r.startedAt)}</span></button>`,
      )
      .join("");
    $("#runsPop").innerHTML = `<h4>Earlier runs on this branch</h4>${items || `<div class="none">No runs yet. Send a request to make one.</div>`}`;
    $$("#runsPop .rrow").forEach(
      (b) =>
        (b.onclick = () => {
          this.togglePop(false);
          this.onPickRun(b.dataset.run);
        }),
    );
  }

  number(runId) {
    const i = this.runs.findIndex((r) => r.runId === runId);
    return i < 0 ? this.runs.length + 1 : i + 1;
  }

  /** Show which earlier run is on screen, with a way back to live. */
  showViewing(run) {
    this.viewing = run ? run.runId : null;
    $(".viewing")?.remove();
    $("#pathTitle").textContent = run ? `Run ${this.number(run.runId)}` : "Run path";
    if (!run) return;
    const bar = document.createElement("div");
    bar.className = "viewing";
    bar.innerHTML = `${icon("history", "width:14px;height:14px")}<span></span><button class="ghost sm" id="backLive">${icon("activity")}Back to live</button>`;
    bar.querySelector("span").textContent = `Showing run ${this.number(run.runId)} from ${clock(run.startedAt)}, not live`;
    $(".path-h").after(bar);
    $("#backLive").onclick = () => this.onLive();
  }
}
