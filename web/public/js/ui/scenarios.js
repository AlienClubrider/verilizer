// Saved scenarios: run one and see pass / fail per step.
import { $, $$, esc, icon } from "./dom.js";
import { plural } from "../core/format.js";

export class ScenarioList {
  /** @param {{onRun: (name: string) => Promise<{pass: boolean, steps: {ok: boolean, detail: string}[]}>}} h */
  constructor(h) {
    this.h = h;
    this.list = [];
    this.results = new Map();
    this.running = null;
    this.disabled = "";
  }

  set(list) {
    this.list = list || [];
    this.results.clear();
    this.render();
  }

  setDisabled(reason) {
    this.disabled = reason;
    this.render();
  }

  render() {
    $("#scnCount").textContent = this.list.length ? plural(this.list.length, "scenario") : "none";
    if (!this.list.length) {
      $("#scns").innerHTML = `<div class="empty">No saved scenarios in this repo yet. Ask the Verilizer MCP to save one from a run.</div>`;
      return;
    }
    $("#scns").innerHTML = this.list
      .map((sc) => {
        const r = this.results.get(sc.name);
        const busy = this.running === sc.name;
        let res = "";
        if (r && r.error) res = `<div class="scn-res"><div class="sline no">${icon("x")}<span>${esc(r.error)}</span></div></div>`;
        else if (r)
          res = `<div class="scn-res"><div><span class="pill ${r.pass ? "" : "red"}">${r.pass ? "Passed" : "Failed"}</span></div>${r.steps
            .map((s, i) => `<div class="sline ${s.ok ? "ok" : "no"}">${icon(s.ok ? "check" : "x")}<span>Step ${i + 1}: ${esc(s.detail || (s.ok ? "as expected" : "failed"))}</span></div>`)
            .join("")}</div>`;
        const off = busy || !!this.running || !!this.disabled;
        return `<div class="scn" data-name="${esc(sc.name)}"><div class="scn-top">${icon("list", "color:var(--text-3)")}<span class="nm">${esc(sc.name)}</span><small>${plural((sc.steps || []).length, "step")}</small><button class="ghost sm scn-run"${off ? " disabled" : ""}${this.disabled ? ` title="${esc(this.disabled)}"` : ""}>${icon("play")}${busy ? "Running…" : "Run"}</button></div>${res}</div>`;
      })
      .join("");
    $$("#scns .scn-run").forEach((b) => (b.onclick = () => this.run(b.closest(".scn").dataset.name)));
  }

  async run(name) {
    this.running = name;
    this.results.delete(name);
    this.render();
    try {
      this.results.set(name, await this.h.onRun(name));
    } catch (e) {
      this.results.set(name, { error: `Couldn't run it. ${e.message}` });
    }
    this.running = null;
    this.render();
  }
}
