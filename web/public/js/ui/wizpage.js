// The Wizualizer tab: runs of temporary tests for the picked repo + branch, and Wizualizer's own page for the picked test.
import { api } from "../api.js";
import { plural } from "../core/format.js";
import { changesLine, outcomeLine, runTone, testName, when } from "../core/wizruns.js";
import { $, esc, icon } from "./dom.js";

const POLL_MS = 3000;

export class WizPage {
  constructor() {
    this.repo = null;
    this.branch = null;
    /** @type {any[]} */
    this.runs = [];
    this.runId = null;
    this.testId = null;
    /** @type {any} full run (with per-line detail) */
    this.detail = null;
    this.visible = false;
    this.error = "";
    this.loaded = false;
    this.timer = null;
    this.gen = 0;
    this.targetSet = false;
    $("#wizRuns").addEventListener("click", (e) => {
      const b = e.target.closest("[data-run]");
      if (b) this.pick(b.dataset.run, null);
    });
    $("#wizTests").addEventListener("click", (e) => {
      const b = e.target.closest("[data-test]");
      if (b) this.pick(this.runId, b.dataset.test);
    });
  }

  /** @param {string|null} repo @param {string|null} branch */
  setTarget(repo, branch) {
    if (this.targetSet && repo === this.repo && branch === this.branch) return;
    this.targetSet = true;
    this.repo = repo;
    this.branch = branch;
    this.runs = [];
    this.runId = null;
    this.testId = null;
    this.detail = null;
    this.loaded = !repo || !branch;
    this.error = "";
    this.render();
    if (this.visible) this.refresh();
  }

  /** @param {boolean} v */
  setVisible(v) {
    this.visible = v;
    clearTimeout(this.timer);
    if (v) this.refresh();
  }

  async refresh() {
    clearTimeout(this.timer);
    const gen = ++this.gen;
    if (!this.targetSet) return this.render();
    if (!this.repo || !this.branch) {
      this.loaded = true;
      return this.render();
    }
    try {
      const runs = await api.wizRuns(this.repo, this.branch);
      if (gen !== this.gen) return;
      this.runs = runs;
      this.error = "";
      if (!runs.some((r) => r.id === this.runId)) {
        this.runId = runs[0]?.id ?? null;
        this.testId = null;
        this.detail = null;
      }
      const sel = runs.find((r) => r.id === this.runId);
      if (sel && (!this.detail || this.detail.id !== sel.id || this.detail.state === "running" || this.detail.tests.length !== sel.tests.length)) {
        this.detail = await api.wizRun(this.repo, sel.id);
        if (gen !== this.gen) return;
      }
    } catch (e) {
      if (gen !== this.gen) return;
      this.error = e.message;
    }
    this.loaded = true;
    this.render();
    if (this.visible && this.runs.some((r) => r.state === "running")) this.timer = setTimeout(() => this.refresh(), POLL_MS);
  }

  async pick(runId, testId) {
    if (runId !== this.runId) {
      this.runId = runId;
      this.detail = null;
      this.render();
      try {
        this.detail = await api.wizRun(this.repo, runId);
      } catch (e) {
        this.error = e.message;
      }
    }
    this.testId = testId;
    this.render();
  }

  render() {
    $("#wizBranch").textContent = this.branch || "";
    this.renderList();
    this.renderFrame();
    if (this.loaded) document.body.dataset.wizLoaded = "";
    else delete document.body.dataset.wizLoaded;
  }

  renderList() {
    $("#wizCount").textContent = this.runs.length ? plural(this.runs.length, "run") : "";
    $("#wizList").hidden = !this.runs.length;
    $("#wizRuns").innerHTML = this.runs
      .map((r, i) => {
        const tone = runTone(r);
        return `<button class="wrun" role="option" data-run="${esc(r.id)}" aria-selected="${r.id === this.runId}">
          <span class="dot ${tone === "pass" ? "" : tone}"></span>
          <b>Run ${this.runs.length - i} <span>· ${esc(when(r.startedAt))}</span></b>
          <span class="wo ${tone}">${esc(outcomeLine(r))}</span>
          <span class="wc mono">${esc(changesLine(r))}</span>
        </button>`;
      })
      .join("");
  }

  renderFrame() {
    const run = this.detail && this.detail.id === this.runId ? this.detail : null;
    const listRun = this.runs.find((r) => r.id === this.runId);
    $("#wizSum").textContent = listRun ? `· ${outcomeLine(listRun)}` : this.loaded && this.branch && !this.error ? "· no runs yet" : "";
    const tests = run ? run.tests : [];
    $("#wizTests").hidden = tests.length < 1;
    const cur = tests.find((t) => t.id === this.testId) || tests.find((t) => t.html) || tests[0] || null;
    $("#wizTests").innerHTML = tests
      .map((t) => {
        const ok = t.outcome === "passed";
        return `<button role="tab" data-test="${esc(t.id)}" aria-selected="${cur && t.id === cur.id}" title="${esc(t.id)}">
          <span class="${ok ? "ok" : "no"}">${icon(ok ? "check" : "x")}</span><span class="mono">${esc(testName(t.id))}</span></button>`;
      })
      .join("");

    const body = $("#wizBody");
    const card = (title, text, extra = "") => {
      body.classList.remove("has-page");
      body.innerHTML = `<div class="wcard"><b>${title}</b>${text}${extra}</div>`;
    };
    if (this.error) return card("Couldn't load Wizualizer runs", esc(this.error));
    if (!this.repo) return card("No repo yet", "Add a repo to Verilizer, then pick a branch in the top menu.");
    if (!this.branch) return card("Pick a branch", "Wizualizer runs are kept per branch.");
    if (!this.loaded) return card("Loading…", "");
    if (!this.runs.length) {
      return card(
        `No Wizualizer runs for <span class="mono">${esc(this.branch)}</span> yet`,
        "Ask your agent, with the Verilizer MCP added: <q>Write temporary tests for this branch's changes and run Wizualizer.</q>",
        `<ol><li><span class="mono">changed_entrypoints</span> finds the entry points that reach the change</li><li><span class="mono">wiz_add_test</span> keeps each test outside the repo</li><li><span class="mono">wiz_run</span> records them; the run shows up here</li></ol>`,
      );
    }
    if (!run) return card("Loading…", "");
    if (!cur) {
      if (run.state === "running") return card("Recording the tests…", "Wizualizer is running them on the branch's last commit. This page updates by itself.");
      return card("This run recorded nothing", esc(run.error || "No test was recorded."));
    }
    if (!cur.html) return card(`${esc(testName(cur.id))} was not recorded`, `<pre>${esc(cur.message || "No reason given.")}</pre>`);
    const src = api.wizPageUrl(this.repo, run.id, cur.html);
    const frame = body.querySelector("iframe");
    if (frame && frame.getAttribute("src") === src) return;
    body.classList.add("has-page");
    body.innerHTML = `<iframe title="Wizualizer: ${esc(cur.id)}" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${esc(src)}"></iframe>`;
  }
}
