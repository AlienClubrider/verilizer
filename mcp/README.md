# Verilizer MCP

Stdio MCP server: an agent sets a repo up for Verilizer, drives its envs, and tests a branch's changes with Wizualizer.

## Install

```sh
cd mcp && npm install && npm run build   # tests: npm test
claude mcp add verilizer -e VERILIZER_URL=http://127.0.0.1:8895 -- node /abs/path/mcp/dist/src/index.js
codex mcp add verilizer --env VERILIZER_URL=http://127.0.0.1:8895 -- node /abs/path/mcp/dist/src/index.js
```

`VERILIZER_URL` defaults to `http://127.0.0.1:8895`. The analyze, config, preset, scenario-saving and `changed_*` tools need no server.

## Set up a new repo (agent steps)

1. `analyze_repo {repo}`: read `services`, `resources`, `entrypoints`, `outboundCalls`, `unknowns`. Open the cited file:line for anything unsure.
2. `write_config {repo, config, files}`: one service per analysed service. Use `dockerfile:` when the repo has one; otherwise write `.verilizer/<svc>.Dockerfile` from `build`. Java services: `java: {}` (Verilizer builds them with the repo's Maven/Gradle on the right JDK, see docs/java.md), always when there is no Dockerfile, a multi-module build, or `build.java.dockerfileNeedsJar`; add `main:` when `build.java.mainProblem` is set. Wire env to `${db.x.url}`, `${queue.x.url}`, `${secret.NAME}`. Don't set the AWS or Spring Cloud AWS endpoint, region or keys: every service already gets them pointed at floci (docs/CONTRACT.md item 10). Make a stub for each outbound call without `toService`. Add presets.
3. `validate_config {repo}`: fix every error.
4. `env_start {repo, branch}`, then `env_status` / `read_logs` if a service fails.
5. `send {entrypoint, preset}`; check with `db_rows`, `queue_history`, `read_logs`.
6. `save_scenario {repo, name, steps}`, then `run_scenario`.

Only `verilizer.yaml` and the `.verilizer/` files it points to are written; literal secrets are refused.

## `analyze_repo` JSON (schemaVersion 1)

Local text analysis (no network, no LLM). Every finding has `file` and 1-based `line`; most have `text`, the source line.

```ts
{ schemaVersion: 1, root, composeFiles: string[],
  services: [{ name, path, language: "java"|"node"|"python"|"go"|"unknown", framework?, manifest,
    build: { container: "dockerfile"|"compose"|"none", dockerfile?, compose?, procfile?,
      buildTool?, buildCommand?, startCommand?, startFrom?, port?: {value, file, line},
      runtimeVersion?: {value, file, line},
      java?: { buildRoot, wrapper, toolVersion?: {value, file, line}, main?: {value, file, line}, mainProblem?, dockerfileNeedsJar? } } }],
  resources: [{ kind: "postgres"|"mysql"|"sqs"|"sns"|"s3"|"redis"|"kafka", name?, service,
    envVars: string[], configKeys: string[], evidence: [{file, line, text}] }],
  entrypoints: [{ kind: "http"|"sqs"|"sns"|"kafka"|"schedule"|"s3", service, method?, path?,
    queue?, topic?, schedule?, handler?, file, line, text, unsure? }],
  outboundCalls: [{ service, client, method?, target?, envVar?, configKey?, toService?, file, line, text }],
  envVars: [{ service, name, file, line }],
  unknowns: [{ service?, what, why, file?, line? }],
  stats: { filesScanned, ms, truncated } }
```

- A `port` with `line: 0` is the framework default, not something found in the code.
- `unsure`/`unknowns` mark what it could not work out (variable paths, untraced URLs, a listener in a separate process) instead of guessing.
- Fields are only added, never changed. `handler` + `file`/`line` let a Wizualizer step map changed lines to entry points.

Reads Spring Boot, Express/Fastify/Koa, FastAPI/Flask, Dockerfile, compose, Procfile, `.env*`, `application.*`. NestJS and Django routes show as unknowns.

## Test a branch's changes with Wizualizer (agent steps)

1. `changed_entrypoints {repo, branch?, base?}`: the entry points that reach the branch's changed code, each with the call chain `via`.
2. Read the cited files, write a temporary test per entry point (in through the route or listener, down the chain), stubbing databases, queues and outside calls.
3. `wiz_add_test {repo, path, content}` per file. The Verilizer server keeps it outside the repo; nothing is committed or added to the PR.
4. `wiz_run {repo}`: records every temporary test on the branch's last commit; returns pass/fail and `changedLinesNoTestRan`. Fix or add tests, run again.
5. `wiz_result {repo}` reads the newest run again. Runs show on Verilizer's Wizualizer tab with Wizualizer's own page per test.

`branch` defaults to the branch checked out in `repo`; `base` to the default branch. Wizualizer records Python (pytest) and Java (JUnit) tests;
for Python the repo's own `.venv` is used. The server needs `wiz` installed (see `server/README.md`).

### `changed_code` JSON

```ts
{ repo, branch, base, mergeBase, head,
  files: [{ file, status: "added"|"modified"|"deleted"|"renamed", service?, language?, test: false,
    changedLines: number[], functions: string[] /* "Name:line" */ }],
  testFiles: string[], warnings?: string[] }
```

### `changed_entrypoints` JSON

Built on `analyze_repo` (same analysis, same entry point objects) plus the diff. Callers are found by name in the service's own code,
so it can over-match a common name; `notes` says when.

```ts
{ repo, branch, base, mergeBase, head,
  changedFunctions: [{ function, file, line, kind: "function"|"class"|"top-level", service?, changedLines: number[], symbol? }],
  entrypoints: [ /* analyze_repo entry point */ & { reaches: CodeRef[], via: CodeRef[] /* handler first, changed code last */, how: "direct"|"calls" }],
  unreached: [CodeRef & { referencedFrom: [CodeRef & { text, test }] }],
  existingTests: [{ file, line, text, mentions }],
  testPlan: [{ service, language, framework, wizualizer: boolean, runner?, testPath?, httpClient?, note?, why? }],
  notes: string[], warnings?: string[], howToUse }
// CodeRef = { function, file, line }
```

### `wiz_run` / `wiz_result` JSON

```ts
{ run, branch, base, head, state: "running"|"finished"|"failed", error?, summary /* "9 of 10 tests passed; 14 of 15 changed lines ran." */,
  changedFiles: string[],
  tests: [{ id, file, outcome: "passed"|"failed"|"error"|"skipped", message?, functionUnderTest?, changedLines: { [file]: { ran: number[], notRun: number[] } } }],
  changedLinesNoTestRan: { [file]: number[] }, screen, hint? }
```
