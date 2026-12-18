import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { analyzeRepo } from "./analysis/analyze.js";
import type { VerilizerApi } from "./api/client.js";
import { savePreset, saveScenario, validateRepoConfig, writeConfig } from "./config/write.js";
import * as ops from "./env/ops.js";
import { changedCode, changedEntrypoints } from "./changes/changes.js";
import * as wiz from "./wiz/ops.js";

type Result = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

const ok = (v: unknown): Result => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }] });
const fail = (e: unknown): Result => ({ content: [{ type: "text", text: `Error: ${(e as Error).message ?? String(e)}` }], isError: true });
const run = (fn: () => unknown | Promise<unknown>) => async (): Promise<Result> => {
  try {
    const v = await fn();
    return v && typeof v === "object" && "ok" in v && (v as { ok: boolean }).ok === false ? { ...ok(v), isError: true } : ok(v);
  } catch (e) { return fail(e); }
};

const repoPath = z.string().describe("Absolute path to the repo root on this machine.");
const envRef = {
  env: z.string().optional().describe("Env id (from env_start / env_status). Or leave out and pass repo (+ branch)."),
  repo: z.string().optional().describe("Repo path or id; used with branch to find the env when env is not given."),
  branch: z.string().optional().describe("Branch of the env; needed only if the repo has envs on several branches."),
};
const json = z.unknown();

export const TOOL_NAMES = [
  "analyze_repo", "write_config", "validate_config", "env_start", "env_status", "env_stop", "env_reset", "list_entrypoints",
  "save_preset", "send", "read_logs", "db_rows", "queue_history", "save_scenario", "run_scenario",
  "changed_code", "changed_entrypoints", "wiz_add_test", "wiz_remove_test", "wiz_run", "wiz_result",
] as const;

export function createServer(api: VerilizerApi): McpServer {
  const server = new McpServer(
    { name: "verilizer", version: "0.1.0" },
    {
      instructions:
        "Verilizer runs a repo's services for one branch in containers (deps from floci) so a change can be tried for real. " +
        "To set up a new repo: analyze_repo -> write_config -> validate_config -> env_start -> send -> save_scenario. " +
        "Only verilizer.yaml and files under .verilizer/ are ever written to the repo; secrets go in as ${secret.NAME}. " +
        "To test a branch's changes with Wizualizer (its recorder is built in; nothing else to install): changed_entrypoints -> write temporary tests -> wiz_add_test -> wiz_run -> wiz_result (tests stay outside the repo).",
    },
  );

  server.registerTool("analyze_repo", {
    title: "Analyze a repo",
    description:
      "Reads a repo on disk (local text analysis: no network, no LLM) and returns JSON describing: services (folder, language, framework, " +
      "how it is built and started: existing Dockerfile/compose/Procfile or none, build tool, build and start commands, port), resources it uses " +
      "(postgres, mysql, sqs, sns, s3, redis, kafka) with the env vars and config keys pointing at them, entry points (HTTP method+path, queue/topic " +
      "listeners, schedules) with handler names, calls that leave the service (toService set when the target is another service in this repo), and " +
      "`unknowns`: things it could not work out. Every finding has file and line so you can check it. Nothing is written to the repo. " +
      "Use this first, read the files behind anything unclear, then build verilizer.yaml with write_config.",
    inputSchema: {
      repo: repoPath,
      service: z.string().optional().describe("Only return findings for this service name."),
    },
  }, (a) => run(() => {
    const r = analyzeRepo(a.repo);
    if (!a.service) return r;
    const keep = <T extends { service?: string }>(xs: T[]) => xs.filter((x) => !x.service || x.service === a.service);
    return { ...r, services: r.services.filter((s) => s.name === a.service), resources: keep(r.resources), entrypoints: keep(r.entrypoints), outboundCalls: keep(r.outboundCalls), envVars: keep(r.envVars), unknowns: keep(r.unknowns) };
  })());

  server.registerTool("write_config", {
    title: "Write verilizer.yaml",
    description:
      "Writes verilizer.yaml in the repo root plus only the .verilizer/ files it points to, after validating them. Format (version 1): " +
      "services.<name> = { path, build: .verilizer/<name>.Dockerfile (only if the repo has no Dockerfile for it) | dockerfile: <repo's own> | image | " +
      "java: {} (Java services: Verilizer builds the module at path itself with the repo's Maven or Gradle, wrapper or not, on the JDK the repo asks for, " +
      "dependencies cached between starts; prefer it for every Java service without a Dockerfile, a multi-module build, or a Dockerfile that copies a prebuilt jar " +
      "(analyze_repo: build.java.dockerfileNeedsJar); add main: <class> when analyze_repo found no single main class, jdk: N only to override), port, health?, " +
      "env: { NAME: \"${db.orders.url}\" | \"${db.orders.jdbcUrl}\" (Java) | \"${queue.x.url}\" | \"${stub.payments.url}\" | \"${secret.NAME}\" | literal; only db.X.url|jdbcUrl|host|port|name|user|password, queue.X.url|name|arn, topic.X.arn|name, bucket.X.name, stub.X.url, secret.NAME are filled; AWS_ENDPOINT_URL, AWS_REGION, dummy AWS keys and SPRING_CLOUD_AWS_ENDPOINT already point at the local emulator, so don't set them }, needs: [resource names], watch: [path globs] }; " +
      "resources.<kind.name> = { type: postgres (db.x)|sqs (queue.x)|sns (topic.x)|s3 (bucket.x), seed?: .verilizer/seed/x.sql, subscribers?: [queues] (sns only) }; " +
      "stubs.<name> = { env: PAYMENTS_URL, routes: [{ match: \"POST /charge\", status: 200, body: {...} }] } for calls that leave the repo; " +
      "entrypoints: [{ id, kind: http|sqs|sns|s3|schedule, service, method, path | queue | topic, presets: [{ name, headers, body }] }]; " +
      "scenarios: .verilizer/scenarios. Rules: files must be under .verilizer/ and referenced by the config; never put literal secrets (passwords, tokens, keys) " +
      "anywhere, use ${secret.NAME}. Refuses to replace an existing verilizer.yaml unless overwrite is true. Returns {ok, errors, warnings, written}.",
    inputSchema: {
      repo: repoPath,
      config: z.record(z.string(), json).optional().describe("verilizer.yaml content as a JSON object. Give this or yaml."),
      yaml: z.string().optional().describe("verilizer.yaml content as YAML text (kept as written, comments included). Give this or config."),
      files: z.array(z.object({ path: z.string().describe("Repo-relative path under .verilizer/"), content: z.string() })).optional()
        .describe("Extra files: Dockerfiles for services without one, seed SQL, scenario YAMLs."),
      overwrite: z.boolean().optional().describe("Replace an existing verilizer.yaml."),
    },
  }, (a) => run(() => {
    if (!a.config === !a.yaml) throw new Error("Give exactly one of config (object) or yaml (text).");
    return writeConfig(a.repo, (a.yaml ?? a.config) as string | Record<string, unknown>, a.files ?? [], a.overwrite ?? false);
  })());

  server.registerTool("validate_config", {
    title: "Validate verilizer.yaml",
    description:
      "Checks verilizer.yaml (from the repo, or the yaml text you pass) and the saved scenarios against the Verilizer format: keys, types, references between " +
      "services/resources/entry points, that referenced files exist, and that no secret is written literally. Returns {ok, errors[], warnings[]} in plain sentences.",
    inputSchema: { repo: repoPath, yaml: z.string().optional().describe("YAML text to check instead of the file on disk.") },
  }, (a) => run(() => validateRepoConfig(a.repo, a.yaml))());

  server.registerTool("env_start", {
    title: "Start an env",
    description:
      "Starts (or restarts) the env for a repo + branch on the Verilizer server: the branch gets its own worktree, the services its diff touches plus their " +
      "resources start in containers. Registers the repo with the server if needed. Waits until ready or failed (up to timeoutSec) unless wait is false. " +
      "Returns env id, status, each service's status/port/reason and resource states.",
    inputSchema: {
      repo: z.string().describe("Repo path (or id known to the server)."),
      branch: z.string().optional().describe("Branch to run. Default: the repo's default branch."),
      wait: z.boolean().optional().describe("Wait for ready/failed. Default true."),
      timeoutSec: z.number().int().positive().max(1800).optional().describe("How long to wait. Default 300."),
    },
  }, (a) => run(() => ops.envStart(api, a))());

  server.registerTool("env_status", {
    title: "Env status",
    description: "Status of one env (services, ports, reasons for failures, resources). With no arguments lists all envs with id, repo, branch and status.",
    inputSchema: envRef,
  }, (a) => run(() => ops.envStatus(api, a))());

  server.registerTool("env_stop", {
    title: "Stop an env",
    description: "Stops an env and removes its containers. Start it again with env_start.",
    inputSchema: envRef,
  }, (a) => run(() => ops.envStop(api, a))());

  server.registerTool("env_reset", {
    title: "Reset an env",
    description: "Puts every resource of the env back to its seed and clears queues and history, without rebuilding images. Use between test runs.",
    inputSchema: envRef,
  }, (a) => run(() => ops.envReset(api, a))());

  server.registerTool("list_entrypoints", {
    title: "List entry points",
    description: "Entry points of a running env (id, kind, target) with their preset names and a short body preview. Use the id and a preset name with send.",
    inputSchema: envRef,
  }, (a) => run(() => ops.listEntrypoints(api, a))());

  server.registerTool("save_preset", {
    title: "Save a preset",
    description:
      "Adds or replaces (by name) a ready-made request on an entry point in the repo's verilizer.yaml, keeping comments. Presets show as clickable templates " +
      "on the Verilizer screen. Never put real credentials in headers; use ${secret.NAME}.",
    inputSchema: {
      repo: repoPath,
      entrypoint: z.string().describe("Entry point id in verilizer.yaml."),
      name: z.string().min(1).describe("Preset name shown on the screen, e.g. \"Simple order\"."),
      headers: z.record(z.string(), z.string()).optional(),
      body: json.optional().describe("Request body (JSON) or message body for queue/topic entry points."),
    },
  }, (a) => run(() => savePreset(a.repo, a.entrypoint, { name: a.name, headers: a.headers, body: a.body }))());

  server.registerTool("send", {
    title: "Send a request",
    description:
      "Sends a request into an entry point of a running env (HTTP call, SQS message or SNS publish), using a preset and/or your own headers/body " +
      "(yours override the preset). Waits briefly, then returns the response (status, ms, body clipped) and a summary of what the run caused: " +
      "event counts, db row changes, queue events, stub calls, error/warn log lines and the last log lines. Use read_logs, db_rows or queue_history for more.",
    inputSchema: {
      ...envRef,
      entrypoint: z.string().describe("Entry point id."),
      preset: z.string().optional().describe("Preset name to start from."),
      headers: z.record(z.string(), z.string()).optional(),
      body: json.optional(),
      method: z.string().optional().describe("Override the HTTP method."),
      path: z.string().optional().describe("Override the HTTP path, e.g. /orders/42."),
      settleMs: z.number().int().min(0).max(30000).optional().describe("How long to wait for the run to finish before summarising. Default 3000."),
    },
  }, (a) => run(() => ops.send(api, a))());

  server.registerTool("read_logs", {
    title: "Read logs",
    description: "Recent log lines of an env, one service or all, newest last, each clipped to 300 chars. Filter by minimum level and/or text. Max 200 lines; pass before (the olderThan value) to page back.",
    inputSchema: {
      ...envRef,
      service: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional().describe("Lines to return. Default 50."),
      level: z.enum(["debug", "info", "warn", "error"]).optional().describe("Minimum level."),
      contains: z.string().optional().describe("Only lines containing this text (case-insensitive)."),
      before: z.string().optional().describe("Return lines older than this event id."),
    },
  }, (a) => run(() => ops.readLogs(api, a))());

  server.registerTool("db_rows", {
    title: "Database rows",
    description: "Without table: lists the tables of a database resource (e.g. db.orders). With table: columns, primary key and up to limit rows (default 20, max 100), cells clipped. where filters by exact column values.",
    inputSchema: {
      ...envRef,
      resource: z.string().describe("Database resource name from verilizer.yaml, e.g. db.orders."),
      table: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      where: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("Exact-match filter, e.g. {\"status\": \"NEW\"}."),
    },
  }, (a) => run(() => ops.dbRows(api, a))());

  server.registerTool("queue_history", {
    title: "Queue history",
    description: "Current depth and the last messages of a queue or topic (arrived, received, deleted, dead), oldest first, bodies clipped. History is kept even for messages consumed within milliseconds.",
    inputSchema: {
      ...envRef,
      resource: z.string().describe("Queue or topic resource name, e.g. queue.order-events."),
      limit: z.number().int().min(1).max(100).optional().describe("Events to return. Default 20."),
    },
  }, (a) => run(() => ops.queueHistory(api, a))());

  server.registerTool("save_scenario", {
    title: "Save a scenario",
    description:
      "Saves a repeatable test as .verilizer/scenarios/<name>.yaml (adds scenarios: .verilizer/scenarios to verilizer.yaml if missing). Steps send to entry points " +
      "(by preset and/or body) and check results. expect keys: status (HTTP status), db ([{resource, table, where, count}]), queue ([{resource, state, count}]), " +
      "logs ([{service, contains}]). Entry points and presets must exist in verilizer.yaml.",
    inputSchema: {
      repo: repoPath,
      name: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/).describe("File-safe name, e.g. order-reaches-billing."),
      steps: z.array(z.object({
        entrypoint: z.string(),
        preset: z.string().optional(),
        body: json.optional(),
        expect: z.record(z.string(), json).optional(),
      })).min(1),
    },
  }, (a) => run(() => saveScenario(a.repo, { name: a.name, steps: a.steps.map((s) => Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined))) as never }))());

  server.registerTool("run_scenario", {
    title: "Run a scenario",
    description: "Runs a saved scenario in an env and returns pass/fail with each step's result and detail.",
    inputSchema: { ...envRef, name: z.string().describe("Scenario name (file name without .yaml).") },
  }, (a) => run(() => ops.runScenario(api, a))());

  // ---------- a branch's changes, tested through Wizualizer ----------
  const branchArgs = {
    repo: repoPath,
    branch: z.string().optional().describe("Branch whose changes to look at. Default: the branch checked out in repo."),
    base: z.string().optional().describe("Branch it is compared with. Default: the default branch (main, master...)."),
  };

  server.registerTool("changed_code", {
    title: "Changed code of a branch",
    description:
      "The branch's diff against its base (what it changed since it left base, committed): each changed file with its service, language, " +
      "changed line numbers (in the branch's version) and the functions those lines sit in (Name:line). Test files are listed apart. Nothing is written.",
    inputSchema: branchArgs,
  }, (a) => run(() => changedCode(a))());

  server.registerTool("changed_entrypoints", {
    title: "Entry points that reach a branch's changes",
    description:
      "Uses the same analysis as analyze_repo plus the branch's diff: finds the functions the change touched, walks their callers by name through " +
      "the service's code, and returns the entry points (HTTP routes, queue/topic listeners, schedules) that reach them, each with `reaches` (changed " +
      "functions) and `via` (call chain from the handler down to the change, file:line each). Also: changedFunctions, `unreached` (changed functions no " +
      "entry point was found for, with where they are referenced), existingTests that already mention changed functions (copy their set-up), " +
      "testPlan per service (where a temporary test goes, test runner, HTTP test client, whether Wizualizer can record it: Python and Java) and notes. " +
      "Callers are matched by name, so check the cited lines when it matters. Nothing is written.",
    inputSchema: branchArgs,
  }, (a) => run(() => changedEntrypoints(a))());

  const wizTarget = {
    repo: z.string().describe("Repo path (or id known to the server)."),
    branch: z.string().optional().describe("Branch the tests are for. Default: the branch checked out in repo."),
  };

  server.registerTool("wiz_add_test", {
    title: "Add a temporary test",
    description:
      "Registers a temporary test you wrote for a branch's changes. It is kept by the Verilizer server outside the repo (never committed, never in the " +
      "PR) and copied into a throwaway checkout of the branch only while wiz_run records it. path is where it would sit in the repo: a pytest file " +
      "(e.g. inventory/tests/test_verilizer_reserve.py) or a JUnit class under src/test/java ending in Test/Tests/IT. It must not be a file the branch " +
      "already has. The same path again replaces it. Stub databases, queues and outside calls inside the test. Returns the branch's temporary tests.",
    inputSchema: {
      ...wizTarget,
      path: z.string().describe("Repo-relative path the test would have."),
      content: z.string().describe("Full source of the test file."),
    },
  }, (a) => run(() => wiz.wizAddTest(api, a))());

  server.registerTool("wiz_remove_test", {
    title: "Remove a temporary test",
    description: "Drops one of a branch's temporary tests. Earlier runs keep their results.",
    inputSchema: { ...wizTarget, path: z.string().describe("Repo-relative path given to wiz_add_test.") },
  }, (a) => run(() => wiz.wizRemoveTest(api, a))());

  server.registerTool("wiz_run", {
    title: "Run Wizualizer on the temporary tests",
    description:
      "Records the branch's temporary tests with the Wizualizer recorder built into Verilizer (nothing else to install; on its last commit, in a throwaway checkout, with the repo's own .venv for Python; for Java " +
      "with the JDK and Maven/Gradle the repo asks for, provided by mise, and the project's own dependencies) and " +
      "marks which of the branch's changed lines each test ran. Waits until done (up to timeoutSec) unless wait is false. Returns pass/fail per test " +
      "with the failure message, the function under test, changed lines ran / not run per file, and changedLinesNoTestRan: write more tests for " +
      "those, or fix a failing test, then run again. The run shows on Verilizer's Wizualizer tab for the branch.",
    inputSchema: {
      ...wizTarget,
      tests: z.array(z.string()).optional().describe("Only these test ids (as wiz_result lists them) or test files. Default: all."),
      base: z.string().optional().describe("Branch the change is compared with. Default: the repo's default branch."),
      wait: z.boolean().optional().describe("Wait for the run to finish. Default true."),
      timeoutSec: z.number().int().positive().max(3600).optional().describe("How long to wait. Default 900."),
    },
  }, (a) => run(() => wiz.wizRun(api, a))());

  server.registerTool("wiz_result", {
    title: "Read a Wizualizer run",
    description: "The latest Wizualizer run of a branch (or the one named): same shape as wiz_run returns.",
    inputSchema: { ...wizTarget, run: z.string().optional().describe("Run id. Default: the newest run for the branch.") },
  }, (a) => run(() => wiz.wizResult(api, a))());

  return server;
}
