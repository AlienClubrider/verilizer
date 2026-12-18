// Wires the screen together: API + live stream in, Board in the middle, views out.
import { api } from "./api.js";
import { Board } from "./core/board.js";
import { openStream } from "./core/stream.js";
import { duration, plural } from "./core/format.js";
import { $, isPhone, reduceMotion } from "./ui/dom.js";
import { initTheme, initPages } from "./ui/shell.js";
import { GridView } from "./ui/grid.js";
import { Sender } from "./ui/sender.js";
import { PathView } from "./ui/path.js";
import { BranchMenu } from "./ui/branches.js";
import { ScenarioList } from "./ui/scenarios.js";
import { WizPage } from "./ui/wizpage.js";

const S = {
  repos: [],
  repo: null,
  branches: [],
  branch: null,
  envs: [],
  env: null,
  board: new Board(),
  /** @type {any[]} entry points of the open env */
  eps: [],
  stream: null,
  streamState: "closed",
  mode: "live",
  shown: null, // the earlier run on screen
  runIds: [],
  running: false,
  waitRun: null,
  error: "",
  poll: null,
  gen: 0, // bumps on every env switch so late answers are ignored
};

const store = {
  get: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
};

initTheme();
const wiz = new WizPage();
initPages((p) => wiz.setVisible(p === "wiz"));

const grid = new GridView();
const sender = new Sender({ onSend: send, onSave: (ep, presets) => api.savePresets(S.repo, ep.id, presets) });
const path = new PathView({
  onStep: (box) => grid.focus(box),
  onPickRun: showRun,
  onLive: backToLive,
  onOpenRuns: refreshRuns,
});
const menu = new BranchMenu({
  onRepo: (id) => {
    menu.toggle(false);
    if (id !== S.repo) loadRepo(id);
  },
  onBranch: (name) => {
    menu.toggle(false);
    selectBranch(name, { start: true });
  },
  onStart: () => envAction("Starting", () => api.startEnv(S.repo, S.branch)),
  onStop: () => envAction("Stopping", () => api.stopEnv(S.env.id)),
  onReset: () => envAction("Resetting data", () => api.resetEnv(S.env.id)),
});
const scenarios = new ScenarioList({ onRun: runScenario });

const renderMenu = () => menu.render({ repos: S.repos, repo: S.repo, branches: S.branches, branch: S.branch, envs: S.envs, env: S.env, error: S.error });
const runNo = (runId) => {
  const i = S.runIds.indexOf(runId);
  return i < 0 ? S.runIds.length + 1 : i + 1;
};

// ---------- status line ----------
function refreshStatus() {
  const env = S.env;
  path.setAction(null);
  if (S.error && (!env || env.status !== "ready")) return path.setStatus("fail", S.error);
  if (!S.repos.length) return path.setStatus("off", "No repos added yet. Ask the Verilizer MCP to set one up.");
  if (!S.branch) return path.setStatus("off", "Pick a branch to start its environment.");
  if (!env || env.status === "stopped") {
    path.setAction("Start", "play", () => envAction("Starting", () => api.startEnv(S.repo, S.branch)));
    return path.setStatus("off", "This branch's environment is stopped.");
  }
  if (env.status === "failed") {
    path.setAction("Try again", "reset", () => envAction("Starting", () => api.startEnv(S.repo, S.branch)));
    return path.setStatus("fail", `The environment failed to start. ${env.error || "No reason given."}`);
  }
  if (env.status === "starting") return path.setStatus("busy", `Starting ${plural(env.services.length + env.resources.length, "container")} for ${S.branch}…`);
  if (S.streamState === "reconnecting") return path.setStatus("busy", "Live updates dropped. Reconnecting…");
  if (S.mode === "history" && S.shown) return path.setStatus("", summary(S.shown.board.run, S.shown.run.runId));
  const run = S.board.run;
  if (run && !run.endTs) return path.setStatus("busy", `Run ${runNo(run.runId)} · running…`);
  if (run) return path.setStatus("", summary(run, run.runId));
  path.setStatus("off", `Ready. ${plural(env.services.length, "service")} this branch touches ${env.services.length === 1 ? "is" : "are"} up.`);
}

function summary(run, runId) {
  if (!run) return "";
  const parts = [plural(run.rows, "row change")];
  if (run.msgs) parts.push(plural(run.msgs, "message"));
  const took = run.endTs ? `finished in ${duration(run.endTs - run.startTs)}` : "still running";
  return `Run ${runNo(runId)} ${took} · ${parts.join(" · ")}`;
}

function sendBlock() {
  const env = S.env;
  const reason = !env || env.status === "stopped" ? "Start the environment first." : env.status === "starting" ? "The environment is still starting." : env.status === "failed" ? "The environment failed to start." : "";
  sender.setDisabled(reason);
  scenarios.setDisabled(reason);
}

// ---------- repo / branch / env ----------
async function boot() {
  try {
    S.repos = await api.repos();
  } catch (e) {
    S.error = e.message;
    renderMenu();
    refreshStatus();
    return;
  }
  const saved = store.get("verilizer-repo");
  const repo = S.repos.find((r) => r.id === saved) || S.repos[0];
  if (!repo) {
    renderMenu();
    refreshStatus();
    wiz.setTarget(null, null);
    sender.setEntrypoints([], { emptyText: "No repo yet." });
    scenarios.set([]);
    return;
  }
  await loadRepo(repo.id);
}

async function loadRepo(id) {
  S.repo = id;
  store.set("verilizer-repo", id);
  S.error = "";
  try {
    [S.branches, S.envs] = await Promise.all([api.branches(id), api.envs()]);
  } catch (e) {
    S.error = e.message;
    S.branches = [];
  }
  api.scenarios(id).then(
    (l) => scenarios.set(l),
    () => scenarios.set([]),
  );
  const saved = store.get(`verilizer-branch:${id}`);
  const ready = S.envs.find((e) => e.repo === id && e.status === "ready");
  const pick =
    S.branches.find((b) => b.name === saved) || S.branches.find((b) => ready && b.name === ready.branch) || S.branches.find((b) => b.default) || S.branches[0];
  await selectBranch(pick ? pick.name : null, { start: false });
}

async function selectBranch(name, { start }) {
  S.branch = name;
  wiz.setTarget(S.repo, name);
  if (name) store.set(`verilizer-branch:${S.repo}`, name);
  S.error = "";
  let env = S.envs.find((e) => e.repo === S.repo && e.branch === name) || null;
  if (name && start && (!env || env.status === "stopped" || env.status === "failed")) {
    try {
      env = await api.startEnv(S.repo, name);
    } catch (e) {
      S.error = `Couldn't start the environment. ${e.message}`;
    }
  }
  openEnv(env);
}

function upsertEnv(env) {
  if (!env) return;
  S.envs = [...S.envs.filter((e) => e.id !== env.id), env];
}

/** Show an environment: new board, live stream, snapshots. */
function openEnv(env) {
  const gen = ++S.gen;
  delete document.body.dataset.loaded; // tests wait for this marker
  if (S.stream) S.stream.close();
  S.stream = null;
  S.streamState = "closed";
  clearTimeout(S.poll);
  upsertEnv(env);
  S.env = env;
  S.board = new Board(env || {});
  S.mode = "live";
  S.shown = null;
  S.runIds = [];
  S.running = false;
  sender.setRunning(false);
  sender.hideResponse();
  path.showViewing(null);
  path.renderSteps(null);
  renderMenu();
  grid.render(S.board, { live: true });
  sendBlock();
  refreshStatus();
  if (!env || env.status === "stopped") {
    sender.setEntrypoints([], { emptyText: "Start this branch's environment to send requests." });
    return;
  }
  S.stream = openStream({
    url: api.eventsUrl(env.id),
    onEvent: (ev) => gen === S.gen && onEvent(ev),
    onState: (st) => {
      if (gen !== S.gen) return;
      S.streamState = st;
      refreshStatus();
    },
  });
  if (env.status === "starting") pollEnv(gen);
  if (env.status === "ready") loadSnapshots(gen);
  if (env.status === "failed") sender.setEntrypoints([], { emptyText: "The environment failed to start, so nothing can be sent yet." });
}

function pollEnv(gen) {
  S.poll = setTimeout(async () => {
    if (gen !== S.gen) return;
    try {
      const env = await api.env(S.env.id);
      if (gen !== S.gen) return;
      upsertEnv(env);
      S.env = env;
      S.board.setEnv(env);
      if (env.status === "starting") pollEnv(gen);
      else if (env.status === "ready") loadSnapshots(gen);
      else if (env.status === "failed") sender.setEntrypoints([], { emptyText: "The environment failed to start, so nothing can be sent yet." });
      grid.render(S.board, { live: true });
    } catch (e) {
      S.error = e.message;
      pollEnv(gen);
    }
    renderMenu();
    sendBlock();
    refreshStatus();
  }, 1000);
}

async function loadSnapshots(gen) {
  const env = S.env;
  const b = S.board;
  const fails = [];
  const guard = (what, p) => p.catch((e) => fails.push(`${what}: ${e.message}`));
  const eps = guard("entry points", api.entrypoints(env.id).then((l) => {
    if (gen !== S.gen) return;
    S.eps = l;
    S.board.setEntrypoints(l);
    sender.setEntrypoints(l);
  }));
  const runs = guard("runs", api.runs(env.id).then((l) => gen === S.gen && setRunIds(l)));
  const dbs = env.resources
    .filter((r) => b.dbs.has(r.name) && r.status !== "failed")
    .map((r) =>
      guard(
        `${r.name} tables`,
        api.tables(env.id, r.name).then((names) => {
          b.setTableNames(r.name, names);
          return Promise.all(names.map((n) => api.table(env.id, r.name, typeof n === "string" ? n : n.name).then((t) => b.loadTable(r.name, typeof n === "string" ? n : n.name, t))));
        }),
      ),
    );
  const qs = env.resources.filter((r) => b.queues.has(r.name)).map((r) => guard(`${r.name}`, api.queue(env.id, r.name).then((q) => b.loadQueue(r.name, q.history || []))));
  const logs = env.services.map((s) => guard(`${s.name} logs`, api.logs(env.id, s.name).then((l) => b.loadLogs(s.name, l || []))));
  await Promise.all([eps, runs, ...dbs, ...qs, ...logs]);
  if (gen !== S.gen) return;
  if (fails.length) S.error = `Couldn't load ${fails.join("; ")}`;
  if (S.mode === "live") grid.render(b, { live: true });
  document.body.dataset.loaded = env.id;
  refreshStatus();
}

function setRunIds(list) {
  S.runIds = [...list].sort((a, b) => a.startedAt - b.startedAt).map((r) => r.runId);
  path.setRuns(list);
}

async function envAction(label, fn) {
  menu.busy = label + "…";
  renderMenu();
  S.error = "";
  let env = S.env;
  try {
    env = await fn();
  } catch (e) {
    S.error = e.message;
  }
  menu.busy = "";
  menu.toggle(false);
  if (S.error) {
    renderMenu();
    refreshStatus();
    return;
  }
  openEnv(env && env.id ? env : S.env);
}

// ---------- live events ----------
function onEvent(ev) {
  if (ev.type === "service" && S.env) {
    S.env = { ...S.env, services: S.env.services.map((s) => (s.name === ev.name ? { ...s, status: ev.status, reason: ev.detail ?? ev.reason ?? s.reason } : s)) };
    upsertEnv(S.env);
  }
  const ch = S.board.apply(ev);
  if (!ch) return;
  if (ch.type === "run" && ch.state === "started" && !S.runIds.includes(ch.run.runId)) S.runIds.push(ch.run.runId);
  if (S.mode !== "live") return;
  grid.change(ch);
  if (ch.type === "run") {
    if (ch.state === "started") path.renderSteps(ch.run);
    else {
      path.finishSteps();
      if (S.waitRun === ch.run.runId) doneRunning();
    }
  }
  if (ch.step) path.addStep(ch.step);
  if (ch.type === "service") renderMenu();
  if (ch.type === "run" || ch.type === "service") refreshStatus();
}

function doneRunning() {
  S.running = false;
  S.waitRun = null;
  sender.setRunning(false);
  refreshStatus();
}

// ---------- send ----------
async function send(req, ep) {
  if (S.mode !== "live") backToLive();
  S.running = true;
  sender.setRunning(true);
  sender.hideResponse();
  if (isPhone()) $(".path").scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
  const gen = S.gen;
  try {
    const res = await api.send(S.env.id, req);
    if (gen !== S.gen) return;
    sender.showResponse(ep.kind, res && res.response);
    const run = S.board.run;
    if (run && run.runId === res.runId && run.endTs) doneRunning();
    else {
      S.waitRun = res.runId;
      // If the finish event never arrives, don't leave Send stuck.
      setTimeout(() => S.waitRun === res.runId && doneRunning(), 30000);
    }
  } catch (e) {
    sender.showError(e.message);
    doneRunning();
  }
}

async function runScenario(name) {
  if (S.mode !== "live") backToLive();
  sender.setDisabled("A scenario is running.");
  try {
    return await api.runScenario(S.env.id, name);
  } finally {
    sendBlock();
  }
}

// ---------- history ----------
async function refreshRuns() {
  if (!S.env || S.env.status !== "ready") return path.setRuns([]);
  try {
    setRunIds(await api.runs(S.env.id));
  } catch (e) {
    $("#runsPop").innerHTML = `<div class="none">Couldn't load runs. ${e.message}</div>`;
  }
}

async function showRun(runId) {
  let run;
  try {
    run = await api.run(S.env.id, runId);
  } catch (e) {
    S.error = e.message;
    refreshStatus();
    S.error = "";
    return;
  }
  const hb = new Board(S.env);
  hb.setEntrypoints(S.eps);
  const evs = [...(run.events || [])].sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  if (!evs.some((e) => e.type === "run" && e.state === "started")) hb.apply({ type: "run", state: "started", runId: run.runId, entrypoint: run.entrypoint, ts: run.startedAt });
  for (const e of evs) hb.apply(e);
  if (run.finishedAt && !hb.run.endTs) hb.apply({ type: "run", state: "finished", runId: run.runId, ts: run.finishedAt });
  S.mode = "history";
  S.shown = { run, board: hb };
  path.showViewing(run);
  path.renderSteps(hb.run);
  grid.render(hb, { live: false });
  const ep = sender.eps.find((e) => e.id === run.entrypoint);
  if (run.response || ep) sender.showResponse(ep ? ep.kind : "http", run.response);
  else sender.hideResponse();
  refreshStatus();
}

function backToLive() {
  S.mode = "live";
  S.shown = null;
  path.showViewing(null);
  path.renderSteps(S.board.run);
  grid.render(S.board, { live: true });
  sender.hideResponse();
  refreshStatus();
}

boot();
// For tests and debugging in the console.
Object.assign(window, { __verilizer: { S, grid } });
