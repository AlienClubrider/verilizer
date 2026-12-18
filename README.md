# Verify

Run one branch of a repo for real, then poke it and watch what happens.

Verify starts the services a branch touches in Docker, with every database, queue, topic and bucket they use
provided by [floci](https://floci.io) (a local cloud emulator). One screen sends a request into any entry point
(HTTP, SQS message, SNS topic) and shows each service's logs, database rows changing live (new and changed rows in
green) and every message that passed through a queue or topic. Branch = environment: several can run side by side.
An MCP lets an AI agent set a repo up (`verify.yaml`) and drive it. Everything stays on your machine.

## Run it (Mac or Linux)

Needs Node 22+, git and Docker (Docker Desktop on a Mac).

```sh
npm run setup      # installs and builds server/, mcp/ and web/
npm start          # http://127.0.0.1:8895
```

Open http://127.0.0.1:8895, pick a repo and branch in the top menu (picking a branch starts its environment),
then send a preset. Stopping the server (Ctrl-C) removes every environment's containers and worktrees.

To try it on the sample shop (two Node services, Postgres, SQS, SNS, a stubbed payment call):

```sh
examples/make-shop-repo.sh /tmp/shop
curl -XPOST localhost:8895/api/repos -d '{"path":"/tmp/shop"}'
```

Settings are environment variables: `VERIFY_PORT` (8895), `VERIFY_HOST` (127.0.0.1, keep it local: the API
starts containers), `VERIFY_HOME` (`~/.verify`). See `server/README.md` for the rest.

## Add the MCP to your agent

After `npm run setup`, with the path to this folder:

```sh
claude mcp add verify -e VERIFY_URL=http://127.0.0.1:8895 -- node /path/to/verify/mcp/dist/src/index.js
codex mcp add verify --env VERIFY_URL=http://127.0.0.1:8895 -- node /path/to/verify/mcp/dist/src/index.js
```

Then ask the agent: "Set this repo up for Verify and prove it works." It runs `analyze_repo`, `write_config`,
`validate_config`, `env_start`, `send` and `save_scenario`. It only ever writes `verify.yaml` and the `.verify/`
files that file points to (Dockerfiles the repo lacked, seed SQL, saved scenarios). Secrets never go in the file:
`${secret.NAME}` is read from the environment Verify runs in. The tools are listed in `mcp/README.md`.

## Test a branch's changes with Wizualizer

With [Wizualizer](https://github.com/AlienClubrider/wizualizer) installed (`wiz` on the PATH, or `VERIFY_WIZ`), ask the agent:
"Write temporary tests for this branch's changes and run Wizualizer." It finds the entry points that reach the changed code
(`changed_entrypoints`), writes tests through them, and records them (`wiz_add_test`, `wiz_run`). The tests stay in Verify's home, never in
the repo or the PR. The **Wizualizer** tab lists each run for the picked branch (when, which changes, passed/failed) and shows Wizualizer's
own page per test. Python (pytest) and Java (JUnit) tests.

## Java repos

Maven or Gradle, wrapper or not, single or multi-module, Spring Boot or a plain main class. Install
[mise](https://mise.jdx.dev) (`brew install mise` on a Mac, `curl https://mise.run | sh` on Linux); no JDK, Maven or
Gradle is needed besides it. Verify reads the JDK and build tool versions from the repo, builds `java: {}` services in
Docker on the matching JDK image with dependencies cached between starts, and has mise provide the same JDK for
Wizualizer tests. How it works and what is not supported: `docs/java.md`. Two sample repos to try it:
`examples/make-java-repos.sh /tmp/java` (Maven multi-module on JDK 17, Gradle Kotlin DSL on JDK 21).

## A repo that already has verify.yaml

A colleague who pulls a repo with `verify.yaml` needs no agent:

1. `npm run setup && npm start` in this folder.
2. Add the repo once: `curl -XPOST localhost:8895/api/repos -d '{"path":"/path/to/repo"}'`.
3. Pick the branch. Verify checks it out into its own worktree (your working tree is never touched), builds the
   services the branch changed against the default branch, and starts them with floci. Presets and saved
   scenarios from the file show up on the left; run a scenario to see pass or fail per step.

Export any `${secret.NAME}` values the file uses before `npm start`.

## Layout

- `server/` runner, HTTP API and live events (Node, TypeScript). Serves the screen.
- `web/` the screen (plain ES modules, light and dark).
- `mcp/` the MCP server and repo analysis.
- `examples/` the sample shop repo.
- `docs/` the mock-up and `CONTRACT.md`, the agreement between the pieces.

## Checks

```sh
npm test                                  # unit tests of all three pieces, plus web typecheck
npm run test:ui --prefix web              # the screen against a fake server (Playwright)
npm run test:real --prefix web            # the screen against the real server, Docker and floci
npm run test:e2e --prefix server          # the runner against Docker and floci
```

On a host that cannot load AppArmor profiles (an unprivileged LXC), add `VERIFY_APPARMOR_SHIM=1`; nothing else needs it.
