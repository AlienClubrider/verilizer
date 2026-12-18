// changed_code and changed_entrypoints: a branch's diff against its base, read from the repo on disk.
// When the branch is not the one checked out, it is read from a throwaway worktree that is removed afterwards.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { analyzeRepo } from "../analysis/analyze.js";
import { readRepo } from "../analysis/files.js";
import type { Analysis, Service } from "../analysis/types.js";
import { parseDiff, type FileDiff } from "./diff.js";
import { describeFiles, reach } from "./reach.js";

const git = (cwd: string, args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

export function repoRootOf(repo: string): string {
  const abs = resolve(repo);
  if (!existsSync(abs)) throw new Error(`The folder ${abs} does not exist.`);
  try { return git(abs, ["rev-parse", "--show-toplevel"]); } catch { throw new Error(`${abs} is not a git repository.`); }
}

export function currentBranch(root: string): string {
  const b = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (b === "HEAD") throw new Error("The repo is on a detached HEAD; pass branch.");
  return b;
}

export function defaultBase(root: string): string {
  try {
    const ref = git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace(/^origin\//, "");
    if (ref) { git(root, ["rev-parse", "--verilizer", "--quiet", `refs/heads/${ref}`]); return ref; }
  } catch { /* no remote head */ }
  for (const b of ["main", "master", "trunk", "develop"]) {
    try { git(root, ["rev-parse", "--verilizer", "--quiet", `refs/heads/${b}`]); return b; } catch { /* next */ }
  }
  throw new Error("No main or master branch found; pass base.");
}

interface Checkout { root: string; repoRoot: string; branch: string; base: string; head: string; mergeBase: string; diffs: FileDiff[]; warnings: string[]; done: () => void }

/** The branch's files on disk plus its diff against base (three-dot: what the branch changed since it left base). */
function checkout(repo: string, branchArg?: string, baseArg?: string): Checkout {
  const repoRoot = repoRootOf(repo);
  const here = currentBranch(repoRoot);
  const branch = branchArg || here;
  const base = baseArg || defaultBase(repoRoot);
  try { git(repoRoot, ["rev-parse", "--verilizer", "--quiet", `${branch}^{commit}`]); } catch { throw new Error(`There is no branch ${branch} in ${repoRoot}.`); }
  if (branch === base) throw new Error(`${branch} is the base branch; pick the branch whose changes you want (or pass base).`);
  const head = git(repoRoot, ["rev-parse", "--short=12", branch]);
  const mergeBase = git(repoRoot, ["merge-base", base, branch]).slice(0, 12);
  const diffs = parseDiff(git(repoRoot, ["diff", "-U0", "--no-color", "--no-ext-diff", "-M", `${base}...${branch}`]));
  const warnings: string[] = [];
  let root = repoRoot;
  let done = () => {};
  if (branch === here) {
    const dirty = git(repoRoot, ["status", "--porcelain", "--untracked-files=no"]);
    if (dirty) warnings.push("The working tree has uncommitted changes. They are read for this analysis, but Wizualizer runs use the branch's last commit: commit them before wiz_run.");
  } else {
    const tmp = mkdtempSync(join(tmpdir(), "verilizer-changes-"));
    git(repoRoot, ["worktree", "add", "--detach", "--force", tmp, branch]);
    root = tmp;
    done = () => {
      try { git(repoRoot, ["worktree", "remove", "--force", tmp]); } catch { /* gone */ }
      rmSync(tmp, { recursive: true, force: true });
      try { git(repoRoot, ["worktree", "prune"]); } catch { /* fine */ }
    };
  }
  return { root, repoRoot, branch, base, head, mergeBase, diffs, warnings, done };
}

function header(c: Checkout) {
  return { repo: c.repoRoot, branch: c.branch, base: c.base, mergeBase: c.mergeBase, head: c.head };
}

export function changedCode(args: { repo: string; branch?: string; base?: string }) {
  const c = checkout(args.repo, args.branch, args.base);
  try {
    const analysis = analyzeRepo(c.root);
    const files = describeFiles(readRepo(c.root), analysis, c.diffs);
    return {
      ...header(c),
      files: files.filter((f) => !f.test),
      testFiles: files.filter((f) => f.test).map((f) => f.file),
      ...(c.warnings.length ? { warnings: c.warnings } : {}),
      next: "changed_entrypoints shows which entry points reach these lines and how to test them.",
    };
  } finally { c.done(); }
}

export function changedEntrypoints(args: { repo: string; branch?: string; base?: string }) {
  const c = checkout(args.repo, args.branch, args.base);
  try {
    const analysis = analyzeRepo(c.root);
    const r = reach(readRepo(c.root), analysis, c.diffs);
    const services = [...new Set(r.changedFunctions.map((f) => f.service).filter((s): s is string => !!s))];
    return {
      ...header(c),
      ...r,
      testPlan: services.map((s) => testPlan(analysis, s, c.repoRoot)),
      ...(c.warnings.length ? { warnings: c.warnings } : {}),
      howToUse:
        "For each entry point, write a temporary test that goes in through it (an HTTP call through the framework's test client, or the listener's handler " +
        "with a message) and takes the path in `via` down to the changed lines; add tests for `unreached` functions directly. Stub databases, queues and " +
        "outside calls in the test (monkeypatch / Mockito). Register each with wiz_add_test, then wiz_run, then wiz_result to see which changed lines ran.",
    };
  } finally { c.done(); }
}

/** Where and how to write a temporary test for a service, so Wizualizer can record it. */
function testPlan(analysis: Analysis, name: string, root: string) {
  const s = analysis.services.find((x) => x.name === name) as Service | undefined;
  if (!s) return { service: name, wizualizer: false, why: "Not a service analyze_repo found." };
  const dir = s.path === "." ? "" : `${s.path}/`;
  if (s.language === "python") {
    const client = s.framework === "fastapi" ? "fastapi.testclient.TestClient(app)" : s.framework === "flask" ? "app.test_client()" : "call the handler function";
    const venv = [".venv", "venv"].some((v) => existsSync(join(root, s.path, v)) || existsSync(join(root, v)));
    return {
      service: name, language: "python", framework: s.framework ?? null, wizualizer: true, runner: "pytest",
      testPath: `${dir}tests/test_verilizer_<what>.py`, httpClient: client,
      ...(venv ? {} : { note: "No .venv found in the repo: Wizualizer runs pytest with its default python, which needs pytest and the service's packages." }),
    };
  }
  if (s.language === "java") {
    const junit = s.build.buildTool ?? "maven";
    return {
      service: name, language: "java", framework: s.framework ?? null, wizualizer: true, runner: `JUnit via ${junit}`,
      testPath: `${dir}src/test/java/<package>/<What>VerilizerTest.java`,
      httpClient: s.framework === "spring-boot" ? "MockMvc (@WebMvcTest or standaloneSetup) with @MockBean for repositories and clients" : "call the handler method",
      toolchain: `Verilizer provides JDK ${s.build.runtimeVersion?.value ?? "(read from the repo)"} and ${s.build.java?.wrapper ? `the ${junit} wrapper` : junit} itself (mise); ` +
        "use only test libraries the module already depends on (JUnit 5, Mockito, Spring test...), no new dependencies." +
        (s.build.java && s.build.java.buildRoot !== s.path ? ` Multi-module build in ${s.build.java.buildRoot}: the test can call code from the modules this one depends on (changed library code is tested through it).` : ""),
    };
  }
  return { service: name, language: s.language, wizualizer: false, why: "Wizualizer records Python and Java tests only; test this service with send / run_scenario instead." };
}

