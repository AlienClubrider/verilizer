// The repo / branch menu in the top bar, with the environment's Start, Stop and Reset.
import { $, $$, esc, icon } from "./dom.js";
import { plural } from "../core/format.js";

const dot = (env) => (!env || env.status === "stopped" ? "off" : env.status === "ready" ? "" : env.status === "starting" ? "busy" : "fail");
const word = (env) =>
  !env || env.status === "stopped" ? "stopped" : env.status === "ready" ? `${env.services.length + env.resources.length} up` : env.status === "starting" ? "starting" : "failed";

export class BranchMenu {
  /** @param {{onRepo: (id: string) => void, onBranch: (name: string) => void, onStart: () => void, onStop: () => void, onReset: () => void}} h */
  constructor(h) {
    this.h = h;
    this.busy = "";
    $("#branchBtn").onclick = (e) => {
      e.stopPropagation();
      this.toggle();
    };
    document.addEventListener("click", (e) => {
      if (!(e.target instanceof Element) || !e.target.closest(".branch")) this.toggle(false);
    });
    document.addEventListener("keydown", (e) => e.key === "Escape" && this.toggle(false));
  }

  toggle(open) {
    const p = $("#branchPop");
    open = open === undefined ? !p.classList.contains("open") : open;
    p.classList.toggle("open", open);
    $("#branchBtn").setAttribute("aria-expanded", String(open));
  }

  /**
   * @param {{repos: any[], repo: string, branches: any[], branch: string, envs: any[], env: any, error?: string}} s
   */
  render(s) {
    const repo = s.repos.find((r) => r.id === s.repo);
    $("#repoName").textContent = repo ? `${repo.name} /` : "";
    $("#branchName").textContent = s.branch || (s.repos.length ? "Pick a branch" : "No repos yet");
    $("#branchEnv").innerHTML = s.branch ? `<span class="dot ${dot(s.env)}"></span>${esc(word(s.env))}` : "";

    $("#repoList").innerHTML =
      s.repos.length > 1
        ? `<h4>Repository</h4>` +
          s.repos
            .map(
              (r) =>
                `<button class="ropt" role="option" data-repo="${esc(r.id)}" aria-selected="${r.id === s.repo}">${icon("folder")}<span>${esc(r.name)}</span><svg class="i ck"><use href="#i-check"/></svg></button>`,
            )
            .join("")
        : "";
    $$("#repoList .ropt").forEach((b) => (b.onclick = () => this.h.onRepo(b.dataset.repo)));

    const envOf = (b) => s.envs.find((e) => e.repo === s.repo && e.branch === b);
    $("#branchList").innerHTML = s.branches.length
      ? s.branches
          .map((b) => {
            const e = envOf(b.name);
            const d = b.default ? "default branch" : `${plural(b.changed || 0, "changed file")}`;
            return `<button class="bopt" role="option" data-b="${esc(b.name)}" aria-selected="${b.name === s.branch}"><svg class="i ck"><use href="#i-check"/></svg><span><span class="bn">${esc(b.name)}</span><br><span class="bd">${esc(d)}</span></span><span class="env"><span class="dot ${dot(e)}"></span><span>${esc(word(e))}</span></span></button>`;
          })
          .join("")
      : `<div class="none">${s.repos.length ? "No branches found in this repo." : "No repos added yet. Ask the Verilizer MCP to set one up."}</div>`;
    $$("#branchList .bopt").forEach((o) => (o.onclick = () => this.h.onBranch(o.dataset.b)));

    const env = s.env;
    const foot = $("#envFoot");
    if (!s.branch) {
      foot.hidden = true;
      return;
    }
    foot.hidden = false;
    const st = env ? env.status : "stopped";
    const can = { start: st === "stopped" || st === "failed", stop: st === "ready" || st === "starting", reset: st === "ready" };
    const b = (id, label, ic, on) => `<button class="ghost sm" id="${id}"${on && !this.busy ? "" : " disabled"}>${icon(ic)}${label}</button>`;
    foot.innerHTML = `<div class="ef"><span class="dot ${dot(env)}"></span><span>Environment for <span class="mono">${esc(s.branch)}</span>: ${esc(this.busy || word(env))}</span></div>
      ${env && env.status === "failed" && env.error ? `<div class="err-line">${esc(env.error)}</div>` : ""}
      ${s.error ? `<div class="err-line">${esc(s.error)}</div>` : ""}
      <div class="acts">${can.start ? b("envStart", st === "failed" ? "Try again" : "Start", "play", true) : b("envStop", "Stop", "stop", can.stop)}${b("envReset", "Reset data", "reset", can.reset)}</div>`;
    $("#envStart") && ($("#envStart").onclick = () => this.h.onStart());
    $("#envStop") && ($("#envStop").onclick = () => this.h.onStop());
    $("#envReset").onclick = () => this.h.onReset();
  }
}
