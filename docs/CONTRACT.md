# Verilizer: shared contract

Three pieces are built in parallel and must fit together. This file is the agreement between them.
Change it only by asking the assistant (`ask`), never on your own: the other workers build against it.

Open docs/mockup/index.html (the approved design) first.

## What it is
A local tool that runs a repo's services for one branch in containers, with every dependency (databases, queues,
topics, buckets, cache) provided by floci (https://floci.io, MIT, cloud emulator). One screen sends a request into any
entry point and shows what happened: logs per service, database rows changing live, queue messages arriving and leaving.
An MCP lets an AI agent set a repo up and drive the tool. Runs on a developer's own machine (Docker).

## Layout of this repo (one owner per folder)
- `server/`  runner + HTTP API + live events. Owner: Runner worker. Node 22 + TypeScript.
- `web/`     the screen. Owner: UI worker. Static files the server serves at `/`. No heavy framework; light + dark theme.
- `mcp/`     MCP server (stdio) + repo analysis. Owner: MCP worker. Node 22 + TypeScript. Talks to the server over the HTTP API only.
- `examples/shop/` sample repo to test against (2 services, Postgres, SQS, one outside call). Owner: Runner worker.
- `docs/`    this contract, spec, mock-up. Owner: assistant.
Each folder has its own package.json for now; the integrator joins them at the end.

## Names and the command (renamed from Verify, 12-18)
- Product Verilizer; command `verilizer`; MCP server name `verilizer`; packages `verilizer`, `verilizer-server`,
  `verilizer-mcp`, `verilizer-web`; settings `VERILIZER_*`; home `~/.verilizer`; repo files `verilizer.yaml` + `.verilizer/`.
- Old names still read when the new ones are absent: `verify.yaml` (then scenarios default to `.verify/scenarios` and
  the tool keeps writing to that file), `.verify/` paths, `~/.verify`, `VERIFY_*`.
- Install: `curl -fsSL https://raw.githubusercontent.com/AlienClubrider/verilizer/main/install.sh | sh` builds into
  `~/.local/share/verilizer` and links `verilizer` onto the PATH. No registry, no telemetry, no update checks.
- `verilizer [start]` server + screen in the foreground; `verilizer mcp` the MCP over stdio (starts the server detached
  if `/api/health` does not answer, pid in `VERILIZER_HOME/server.pid`, log `server.log`); `verilizer mcp install`
  (Claude Code user scope, Codex); `stop`, `doctor`, `update` (re-runs install.sh), `uninstall [--purge]`.

## Files the tool puts in a user's repo (keep it small)
- `verilizer.yaml` in the repo root.
- `.verilizer/` : only what the YAML points to (Dockerfiles the repo lacked, seed SQL, scenarios). Few files, no clutter.

```yaml
version: 1
services:
  orders-api:
    path: services/orders            # folder in the repo
    build: .verilizer/orders.Dockerfile # or `dockerfile: services/orders/Dockerfile`, or `image: ...`
    port: 8080
    health: /health                  # optional
    env: { DB_URL: "${db.orders.url}", QUEUE_URL: "${queue.order-events.url}" }
    needs: [db.orders, queue.order-events]
    watch: [services/orders/**]      # a branch diff touching these paths means this service is deployed
resources:                           # all provided by floci
  db.orders:          { type: postgres, seed: .verilizer/seed/orders.sql }
  queue.order-events: { type: sqs }
  topic.order-placed: { type: sns, subscribers: [queue.order-events] }
  bucket.uploads:     { type: s3 }
stubs:                               # calls that leave the repo (other teams' services, third parties)
  payments: { env: PAYMENTS_URL, routes: [{ match: "POST /charge", status: 200, body: { ok: true } }] }
entrypoints:
  - id: create-order
    kind: http                       # http | sqs | sns | s3 | schedule
    service: orders-api
    method: POST
    path: /orders
    presets: [{ name: "Simple order", headers: {}, body: { sku: "A1", qty: 2 } }]
  - id: order-event
    kind: sqs
    queue: queue.order-events
    presets: [{ name: "Order placed", body: { orderId: 1 } }]
scenarios: .verilizer/scenarios        # one YAML per saved scenario: steps (send) + expect (db rows, queue messages, log lines, http status)
```

## Environments
- Branch = environment. Starting an env for a branch checks that branch out into its own git worktree (never touches
  the user's working tree), works out which services the diff against the default branch touches (plus what they need),
  and starts those plus the floci resources. No diff: all services.
- Several envs can run at once: each gets its own Docker network/project name and its own host ports.
- `reset` puts every resource back to its seed and clears queues/history, without rebuilding images.

## HTTP API (server, default port 8895, JSON)
- `GET  /api/repos` · `POST /api/repos {path}` · `GET /api/repos/:repo/branches` (marks default, shows changed-file count)
- `GET  /api/repos/:repo/config` · `PUT /api/repos/:repo/config {yaml}` · `POST /api/repos/:repo/config/validate {yaml}` -> `{ok, errors[]}`
- `GET  /api/envs` · `POST /api/envs {repo, branch}` -> env · `GET /api/envs/:env` · `DELETE /api/envs/:env` · `POST /api/envs/:env/reset`
  env = `{id, repo, branch, status: starting|ready|failed|stopped, error?, services:[{name, status, port, reason}], resources:[{name, type, status}]}`
- `GET  /api/envs/:env/entrypoints` (with presets) · `PUT /api/repos/:repo/entrypoints/:id/presets` (saved back into verilizer.yaml)
- `POST /api/envs/:env/send {entrypoint, headers?, body?, method?, path?}` -> `{runId, response?: {status, headers, body, ms}}`
- `GET  /api/envs/:env/runs` · `GET /api/envs/:env/runs/:runId` (everything that happened in that run, for history)
- `GET  /api/envs/:env/db/:resource/tables` · `GET /api/envs/:env/db/:resource/tables/:table?limit=` -> `{columns, pk, rows}`
- `GET  /api/envs/:env/queues/:resource` -> `{depth, history:[queue event]}` (history kept even when a message is gone in ms)
- `GET  /api/envs/:env/logs?service=&limit=&before=`
- `GET  /api/repos/:repo/scenarios` · `PUT /api/repos/:repo/scenarios/:name` · `POST /api/envs/:env/scenarios/:name/run` -> `{pass, steps:[{ok, detail}]}`
- `GET  /api/envs/:env/events` Server-Sent Events, one JSON per event, each with `ts` and (when known) `runId`:
  - `{type:"service", name, status}`
  - `{type:"log", service, level, message, fields, raw, format: json|logfmt|text}` (server parses; the screen only renders)
  - `{type:"db", resource, table, op: insert|update|delete, pk, row, changed:[columns]}`
  - `{type:"queue", resource, messageId, state: arrived|received|deleted|dead, body, attributes}`
  - `{type:"stub", name, request, response}` · `{type:"run", runId, state: started|finished, entrypoint}`
Errors: HTTP 4xx/5xx with `{error: "plain sentence"}`.

### Response shapes (added 12-18, agreed with the screen)
1. `GET /api/repos` -> `[{id, name, path}]`; `:repo` is the id. Branches -> `[{name, default, changed}]` (changed = file count).
2. An env is found by repo + branch in `GET /api/envs`. Stop = DELETE; start again = POST.
3. Entrypoints -> `[{id, kind, service?, queue?, topic?, method?, path?, source?, presets:[{name, headers, body}]}]`.
4. DB table -> `{columns:[{name, type}], pk:[names], rows:[{col: value}]}`; a db event's `row` is the same object shape.
5. `GET runs` -> `[{runId, entrypoint, state, startedAt, finishedAt?}]`; `GET runs/:runId` -> that plus `{request, response?, events:[same objects as SSE]}`.
6. SSE: every event has a numeric, increasing `id`, sent as the SSE `id:` line; on reconnect the server replays events after `Last-Event-ID`. `ts` = ms since epoch.
7. A queue in `env.resources` may carry optional `producers[]` / `consumers[]` (a topic: `subscribers[]`). Queue history = that queue's events, oldest first.
8. Scenarios list -> `[{name, steps:[{entrypoint, preset?, body?, expect}]}]`.

### Config details (added 12-18, agreed with the MCP)
9. Values the runner fills in `env`: `${db.X.url}` (postgres://user:pass@host:port/name) `${db.X.jdbcUrl}` (jdbc:postgresql://host:port/name, for Java) `${db.X.host}` `${db.X.port}` `${db.X.name}` `${db.X.user}` `${db.X.password}`,
   `${queue.X.url}` `${queue.X.name}` `${queue.X.arn}`, `${topic.X.arn}` `${topic.X.name}`, `${bucket.X.name}`, `${stub.X.url}`,
   `${secret.NAME}` (from the developer's own environment). Any other name is a validation error.
10. Every service container also gets, without being asked: `AWS_ENDPOINT_URL` (floci), `AWS_REGION`, `AWS_DEFAULT_REGION`,
    `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (dummy values), so no SDK call can reach real AWS. For Spring Cloud AWS
    (which ignores `AWS_ENDPOINT_URL`) also `SPRING_CLOUD_AWS_ENDPOINT` (the same floci URL) and
    `SPRING_CLOUD_AWS_S3_PATH_STYLE_ACCESS_ENABLED=true`; its region and credentials already come from the `AWS_*` ones.
    A value set in the service's `env` in verilizer.yaml wins over any of these.
11. Scenario `expect` keys: `status` (HTTP status), `db` `[{resource, table, where, count}]`, `queue` `[{resource, state, count}]`,
    `logs` `[{service, contains}]`. The runner checks exactly these.
12. Entry point keys by kind: http `service, method, path`; sqs `queue`; sns `topic`; s3 `bucket` (+ `key`); schedule `service` + `schedule`.
13. `GET /api/envs/:env/logs` -> array of log events (same objects as SSE), newest last.

### Wizualizer runs (added 12-18, phase 2)
Temporary tests an agent writes for a branch's changes, recorded by Wizualizer (Python/pytest and Java/JUnit). They are
kept in `VERILIZER_HOME/wizualizer/<repo>/` (never in the repo, never in the PR) and copied into a throwaway worktree of the
branch's last commit only while a run records them; recordings stay in `VERILIZER_HOME`.
14. `GET /api/repos/:repo/wizualizer/tests?branch=` -> `[{path, bytes, updatedAt}]` · `PUT .../wizualizer/tests {branch, path, content}` ->
    `{path, bytes, updatedAt, language, replaced}` (path: a pytest file or a JUnit class under `src/test/java`, not a file the branch has) ·
    `DELETE .../wizualizer/tests?branch=&path=`.
15. `POST /api/repos/:repo/wizualizer/runs {branch, tests?, base?}` -> 202 run (state `running`); one run at a time per branch.
    `GET .../wizualizer/runs?branch=` -> runs newest first, tests without `lines` · `GET .../wizualizer/runs/:run` -> run.
    Run = `{id, repo, branch, base, head, state: running|finished|failed, error?, startedAt, finishedAt?, changedFiles[], testFiles[],
    tests:[{id, file, outcome: passed|failed|error|skipped, message?, html?, focus?, lines: {file: {line: ran|not_run|import_time|neutral}}}],
    summary: {tests, passed, failed, changedLines: {ran, notRun, measured}}}` (`lines` = the branch's changed lines only, repo-relative).
16. `GET .../wizualizer/runs/:run/pages/:html` -> Wizualizer's own static page for one test, unchanged, sent with a `sandbox allow-scripts` CSP.

### Java (added 12-18, see docs/java.md)
17. A service may be built with `java: {}` or `java: { main?: <class>, jdk?: <N> }` instead of `build`/`dockerfile`/`image` (exactly one
    of the four). The runner reads the JDK and Maven/Gradle from the branch's files, builds the module at `path` in Docker (BuildKit
    caches `verilizer-java-m2` / `verilizer-java-gradle`, `~/.m2/settings.xml` and `~/.gradle/gradle.properties` as build secrets) and
    runs the main class on a JRE. The service's `reason` says which tool and JDK it used.
18. Runs use the recorder built into Verilizer (`recorder/`, refreshed with `scripts/sync-recorder.sh`; `VERILIZER_WIZ` overrides it
    with an outside `wiz`) on Python 3.12+: the repo's `.venv`, else mise's, else the machine's (`VERILIZER_PYTHON` overrides).
    A Java Wizualizer run gets the JDK and Maven/Gradle from mise (`VERILIZER_MISE`), plus `python@3.13` when the machine has no
    Python 3.12+, and the run carries
    `toolchains?: [{dir, text}]`, e.g. "Maven 3.9.9 (wrapper) on JDK 17 (pom.xml (maven.compiler.release))". Without mise each test
    is an `error` whose message says what to install.
19. `analyze_repo` services may carry `build.java` `{buildRoot, wrapper, toolVersion?, main?, mainProblem?, dockerfileNeedsJar?}`;
    Java modules with no main class and no framework are libraries, reported in `unknowns`, not as services.

## MCP tools (mcp/, stdio)
`analyze_repo` (services, how each is built/run, resources used, entry points, outside calls; the result is returned,
not stored as extra files in the repo) · `write_config` · `validate_config` · `env_start` · `env_status` · `env_stop` ·
`env_reset` · `list_entrypoints` · `save_preset` · `send` · `read_logs` · `db_rows` · `queue_history` · `save_scenario` · `run_scenario` ·
`changed_code` · `changed_entrypoints` (a branch's diff against its base, and the entry points that reach it, built on `analyze_repo`'s
analysis) · `wiz_add_test` · `wiz_remove_test` · `wiz_run` · `wiz_result` (temporary tests and Wizualizer runs, over API items 14-16).
The analysis is also what a later Wizualizer step will reuse (find entry points that reach a PR's changed code), so
keep `analyze_repo`'s output a documented JSON shape in mcp/README.md.

## Defaults chosen where the spec left them open
Seed + reset per run: yes. Outside calls: stubs in the YAML. Extra entry points: schedule and s3 kinds exist in the format,
first version must work for http, sqs, sns. Saved scenarios with expected results: yes. Secrets: never written into verilizer.yaml;
`env` may reference `${secret.NAME}` read from the developer's own environment.

## Competitors (why this shape)
Signadot: per-PR sandboxes, needs Kubernetes. Ito: hosted, $40/seat, 20-90 min per review, code leaves the machine.
Keploy: records real API calls into tests and mocks. LocalStack/Testcontainers/Tilt: bring up dependencies but no one screen.
We lose on: polish, CI integration, recorded traffic. We win on: fully local, no Kubernetes, branch = environment, one live
screen for logs + database + queues, an AI sets the repo up through the MCP, and a colleague runs the same YAML.
