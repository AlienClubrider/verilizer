#!/usr/bin/env node
// The `verilizer` command: run the server and screen, the MCP over stdio, and look after the install.
// Plain Node, no dependencies; a release carries its own Node (node/bin/node) to run it. Nothing here phones home.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(APP, "server", "dist", "src", "main.js");
const MCP = path.join(APP, "mcp", "dist", "src", "index.js");
const env = { ...process.env };
// Settings from before the rename to Verilizer still count.
for (const [k, v] of Object.entries(process.env)) {
  if (k.startsWith("VERIFY_") && env["VERILIZER_" + k.slice(7)] === undefined) env["VERILIZER_" + k.slice(7)] = v;
}
// An agent app may start us with a bare PATH (a Mac app gets /usr/bin:/bin). Docker, mise and Python are looked up on the
// PATH, so also look where Homebrew, Docker Desktop (~/.docker/bin when its CLI tools are installed per user),
// OrbStack and the mise/uv installers put them. Appended, so the user's own PATH still wins.
const extra = ["/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".docker", "bin"),
  "/Applications/Docker.app/Contents/Resources/bin", path.join(os.homedir(), ".orbstack", "bin"), path.join(os.homedir(), ".local", "bin")];
const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
env.PATH = process.env.PATH = [...dirs, ...extra.filter((d) => !dirs.includes(d) && fs.existsSync(d))].join(path.delimiter);
const HOME = path.resolve(env.VERILIZER_HOME ?? defaultHome());
const PORT = Number(env.VERILIZER_PORT ?? 8895);
const URL_ = (env.VERILIZER_URL ?? `http://${env.VERILIZER_HOST ?? "127.0.0.1"}:${PORT}`).replace(/\/+$/, "");
const PIDFILE = path.join(HOME, "server.pid");
const LOG = path.join(HOME, "server.log");

function defaultHome() {
  const home = path.join(os.homedir(), ".verilizer");
  const old = path.join(os.homedir(), ".verify");
  return !fs.existsSync(home) && fs.existsSync(old) ? old : home;
}

const HELP = `Verilizer: run one branch of a repo in Docker and watch what happens.

  verilizer [start]       run the server and screen here (${URL_}); Ctrl-C stops it
  verilizer mcp           the MCP over stdio; starts the server in the background if it is not running
  verilizer mcp install   add the MCP to Claude Code and Codex (whichever is installed)
  verilizer stop          stop a server the MCP started in the background
  verilizer doctor        check Docker and the rest of what Verilizer uses
  verilizer update        install the latest version
  verilizer uninstall     remove Verilizer (add --purge to also delete ${HOME})

Hook it up by hand: claude mcp add verilizer -- verilizer mcp`;

const say = (s) => process.stdout.write(s + "\n");
const warn = (s) => process.stderr.write(s + "\n");

async function running() {
  try {
    const r = await fetch(URL_ + "/api/health", { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

function needBuild() {
  if (fs.existsSync(SERVER) && fs.existsSync(MCP)) return;
  warn(`Verilizer is not complete in ${APP}. Run the install line again: curl -fsSL https://raw.githubusercontent.com/AlienClubrider/verilizer/main/install.sh | sh`);
  process.exit(1);
}

async function start() {
  needBuild();
  if (await running()) { say(`Verilizer is already running at ${URL_}`); return; }
  // Its own process group, so each Ctrl-C reaches the server once, through us: the first removes its environments
  // and exits, a second one forces it.
  const child = spawn(process.execPath, [SERVER], { stdio: "inherit", env, cwd: APP, detached: true });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => child.kill(sig === "SIGINT" ? "SIGINT" : "SIGTERM"));
  child.on("exit", (code) => process.exit(code ?? 0));
}

function readPid() {
  try { const pid = Number(fs.readFileSync(PIDFILE, "utf8").trim()); return pid > 0 ? pid : null; } catch { return null; }
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Starts the server detached (it outlives the MCP), logging to LOG. Returns true once it answers. */
async function startBackground() {
  fs.mkdirSync(HOME, { recursive: true });
  const out = fs.openSync(LOG, "a");
  const child = spawn(process.execPath, [SERVER], { detached: true, stdio: ["ignore", out, out], env, cwd: APP });
  fs.writeFileSync(PIDFILE, String(child.pid));
  child.unref();
  for (let i = 0; i < 100; i++) {
    if (await running()) return true;
    if (!alive(child.pid)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return running();
}

async function mcp() {
  needBuild();
  if (!(await running())) {
    const ok = env.VERILIZER_URL ? false : await startBackground();
    warn(ok
      ? `verilizer: started the server at ${URL_} (log: ${LOG}; stop it with: verilizer stop)`
      : `verilizer: the server at ${URL_} is not answering. Run "verilizer doctor", or start it with "verilizer start" (log: ${LOG}).`);
  }
  process.env.VERILIZER_URL = URL_;
  await import(pathToFileURL(MCP).href);
}

async function stop() {
  const pid = readPid();
  if (!pid || !alive(pid)) {
    say((await running()) ? `Verilizer at ${URL_} was not started by the MCP; stop it where it runs (Ctrl-C).` : "Verilizer is not running.");
    try { fs.rmSync(PIDFILE); } catch { /* none */ }
    return;
  }
  process.kill(pid, "SIGTERM");
  say("Stopping Verilizer (it removes its environments first)...");
  for (let i = 0; i < 1800 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  fs.rmSync(PIDFILE, { force: true });
  say(alive(pid) ? `Verilizer (pid ${pid}) is still stopping.` : "Stopped.");
}

const which = (cmd) => {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};
const run = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8", timeout: 20000 });

/** The command agents should run: the installed link if there is one, else this file. */
function selfCommand() {
  const link = readLink();
  return link && fs.existsSync(link) ? link : (which("verilizer") ?? path.join(APP, "bin", "verilizer.mjs"));
}
function readLink() {
  try { return fs.readFileSync(path.join(APP, ".link"), "utf8").trim() || null; } catch { return null; }
}

function mcpInstall() {
  const cmd = selfCommand();
  let done = 0;
  if (which("claude")) {
    run("claude", ["mcp", "remove", "--scope", "user", "verilizer"]);
    const r = run("claude", ["mcp", "add", "--scope", "user", "verilizer", "--", cmd, "mcp"]);
    say(r.status === 0 ? "Claude Code: added the verilizer MCP (all projects)." : `Claude Code: could not add it: ${(r.stderr || r.stdout).trim()}`);
    if (r.status === 0) done++;
  }
  if (which("codex")) {
    run("codex", ["mcp", "remove", "verilizer"]);
    const r = run("codex", ["mcp", "add", "verilizer", "--", cmd, "mcp"]);
    say(r.status === 0 ? "Codex: added the verilizer MCP." : `Codex: could not add it: ${(r.stderr || r.stdout).trim()}`);
    if (r.status === 0) done++;
  }
  if (!which("claude") && !which("codex")) say(`Neither Claude Code nor Codex is on the PATH. Add this command to your agent's MCP settings: ${cmd} mcp`);
  else if (done) say('Start a new agent session, then ask: "Set this repo up for Verilizer and prove it works."');
}

async function doctor() {
  let bad = 0;
  const line = (ok, text, fix) => { say(`${ok ? "ok  " : "MISSING"}  ${text}${ok || !fix ? "" : `\n         ${fix}`}`); if (!ok) bad++; };
  const note = (text) => say(`ok    ${text}`);
  const mac = process.platform === "darwin";
  const getDocker = mac ? "Install Docker Desktop, OrbStack or Colima, and open it once." : "Install Docker Engine: https://docs.docker.com/engine/install/";
  const docker = which("docker");
  line(!!docker, "Docker command", getDocker);
  let dockerOk = !!docker;
  if (docker) {
    const r = run("docker", ["info", "--format", "{{.ServerVersion}} {{.OSType}}/{{.Architecture}}"]);
    const why = (r.stderr || "").trim().split("\n")[0];
    dockerOk = r.status === 0;
    line(dockerOk, dockerOk ? `Docker engine ${r.stdout.trim()}` : "Docker engine is not answering",
      mac ? "Open Docker Desktop (or OrbStack / Colima) and wait until it says it is running." :
        /permission denied/i.test(why) ? "Your user cannot use Docker: sudo usermod -aG docker $USER, then log in again." : `Start Docker (sudo systemctl start docker). ${why}`);
  }
  const bundled = path.join(APP, "node", "bin", "node");
  if (fs.existsSync(bundled)) note(`Node ${process.versions.node} (comes with Verilizer)`);
  else line(Number(process.versions.node.split(".")[0]) >= 22, `Node ${process.versions.node} (needs 22 or newer)`, "Install Verilizer with the install line, which brings its own Node.");
  line(!!which("git"), "git (Verilizer reads your repos with it)", mac ? "Install it with: xcode-select --install" : "Install git with your package manager.");
  line(fs.existsSync(SERVER) && fs.existsSync(MCP), `Verilizer installed in ${APP}`, "Run the install line again (see the README).");
  const recorder = fs.existsSync(path.join(APP, "recorder", "wizualizer", "cli.py"));
  line(recorder, `Wizualizer recorder built in (${path.join(APP, "recorder")})`, "Run the install line again (see the README).");
  const mise = env.VERILIZER_MISE || which("mise") || ["~/.local/bin/mise", "/opt/homebrew/bin/mise", "/usr/local/bin/mise"].map((p) => p.replace("~", os.homedir())).find((p) => fs.existsSync(p));
  const ownMise = path.join(HOME, "tools", "mise", "bin", "mise");
  note(mise ? `mise for Java repos: yours (${mise})` : fs.existsSync(ownMise) ? `mise for Java repos: Verilizer's own (${ownMise})`
    : "mise for Java repos: Verilizer fetches its own the first time a Java recording needs it");
  const py = recorderPython();
  note(py ? `Python for recordings: ${py}` : "Python for recordings: Verilizer fetches one the first time a recording needs it");
  const up = await running();
  say(`${up ? "ok  " : "--  "}  server ${up ? `running at ${URL_}` : `not running (verilizer start, or let the MCP start it)`}`);
  if (!dockerOk) say(`\nDocker is the one thing Verilizer needs that it cannot bring itself. ${getDocker}`);
  say(bad ? `\n${bad} thing${bad > 1 ? "s" : ""} to fix before Verilizer can run.` : "\nReady.");
  process.exitCode = bad ? 1 : 0;
}

/** The Python 3.12+ the built-in recorder runs on when a repo has no .venv of its own (same search as the server). */
function recorderPython() {
  if (env.VERILIZER_PYTHON) return env.VERILIZER_PYTHON;
  const dirs = [...(env.PATH ?? "").split(path.delimiter).filter(Boolean)];
  for (const name of ["python3.14", "python3.13", "python3.12", "python3"]) {
    for (const d of dirs) {
      const p = path.join(d, name);
      if (!fs.existsSync(p)) continue;
      const r = spawnSync(p, ["-c", "import sys; print(sys.version_info >= (3, 12))"], { encoding: "utf8", timeout: 15000 });
      if (r.status === 0 && r.stdout.trim() === "True") return p;
    }
  }
  return null;
}

function update() {
  const script = path.join(APP, "install.sh");
  if (!fs.existsSync(script)) { warn(`No install.sh in ${APP}; run the install line from the README again.`); process.exit(1); }
  const r = spawnSync("sh", [script], { stdio: "inherit", env: { ...process.env, VERILIZER_APP: APP } });
  if (r.status === 0 && readPid() && alive(readPid())) say("The server the MCP started still runs the old version: verilizer stop (the MCP starts the new one).");
  process.exit(r.status ?? 1);
}

async function uninstall(purge) {
  if (readPid() && alive(readPid())) await stop();
  if (which("claude")) run("claude", ["mcp", "remove", "--scope", "user", "verilizer"]);
  if (which("codex")) run("codex", ["mcp", "remove", "verilizer"]);
  const link = readLink();
  if (link) { try { if (fs.lstatSync(link).isSymbolicLink()) fs.rmSync(link); } catch { /* gone */ } }
  fs.rmSync(APP, { recursive: true, force: true });
  say(`Removed Verilizer (${APP}${link ? ` and ${link}` : ""}) and its MCP entries.`);
  if (purge) { fs.rmSync(HOME, { recursive: true, force: true }); say(`Deleted ${HOME}.`); }
  else if (fs.existsSync(HOME)) say(`Kept your repo list and saved tests in ${HOME}; delete that folder to remove them too.`);
}

const [cmd = "start", sub] = process.argv.slice(2);
switch (cmd) {
  case "start": await start(); break;
  case "mcp": if (sub === "install") mcpInstall(); else await mcp(); break;
  case "stop": await stop(); break;
  case "doctor": await doctor(); break;
  case "update": update(); break;
  case "uninstall": await uninstall(process.argv.includes("--purge")); break;
  case "version": case "--version": case "-v":
    say(JSON.parse(fs.readFileSync(path.join(APP, "package.json"), "utf8")).version); break;
  case "help": case "--help": case "-h": say(HELP); break;
  default: warn(`Unknown command "${cmd}".\n\n${HELP}`); process.exit(2);
}
