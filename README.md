# Verilizer

```sh
curl -fsSL https://raw.githubusercontent.com/AlienClubrider/verilizer/main/install.sh | sh
verilizer mcp install    # or: claude mcp add verilizer -- verilizer mcp
```

Needs Node 22+, git and Docker (Docker Desktop, OrbStack or Colima on a Mac). `verilizer doctor` says what is missing.
Then ask your agent: "Set this repo up for Verilizer and prove it works."

Run one branch of a repo for real, then poke it and watch what happens.

Verilizer starts the services a branch touches in Docker, with every database, queue, topic and bucket they use
provided by [floci](https://floci.io) (a local cloud emulator). One screen sends a request into any entry point
(HTTP, SQS message, SNS topic) and shows each service's logs, database rows changing live (new and changed rows in
green) and every message that passed through a queue or topic. Branch = environment: several can run side by side.
An MCP lets an AI agent set a repo up (`verilizer.yaml`) and drive it. Everything stays on your machine; nothing is
sent anywhere and it never checks for updates by itself.

## Commands

```sh
verilizer start          # the server and screen at http://127.0.0.1:8895; Ctrl-C stops it
verilizer mcp            # the MCP over stdio; starts the server in the background if it is not running
verilizer mcp install    # adds the MCP to Claude Code and Codex, whichever is installed
verilizer stop           # stops a server the MCP started
verilizer doctor         # checks Node, git, Docker, mise, Python and the built-in recorder
verilizer update         # installs the latest version
verilizer uninstall      # removes it (keeps ~/.verilizer; add --purge to delete that too)
```

Codex by hand: `codex mcp add verilizer -- verilizer mcp`. The installer builds into `~/.local/share/verilizer` and links
`verilizer` into a folder on your PATH (it says which, and how to add `~/.local/bin` if none fits).

On a Mac it needs nothing extra: Verilizer drives Docker through the `docker` command and its current context
(Docker Desktop, OrbStack or Colima), finds Homebrew, Docker Desktop and mise even when an agent app starts it with a
bare PATH, and never turns on the AppArmor shim (that is only for an unprivileged Linux container, see below).

Open http://127.0.0.1:8895, pick a repo and branch in the top menu (picking a branch starts its environment),
then send a preset. Stopping the server removes every environment's containers and worktrees.

Settings are environment variables: `VERILIZER_PORT` (8895), `VERILIZER_HOST` (127.0.0.1, keep it local: the API
starts containers), `VERILIZER_HOME` (`~/.verilizer`). See `server/README.md` for the rest. Repos set up before the
rename keep working: `verify.yaml`, `.verify/`, `~/.verify` and `VERIFY_*` are still read when the new names are absent.

## What the agent does

It runs `analyze_repo`, `write_config`, `validate_config`, `env_start`, `send` and `save_scenario`. It only ever writes
`verilizer.yaml` and the `.verilizer/` files that file points to (Dockerfiles the repo lacked, seed SQL, saved
scenarios). Secrets never go in the file: `${secret.NAME}` is read from the environment Verilizer runs in. The tools
are listed in `mcp/README.md`.

To try it on the sample shop (two Node services, Postgres, SQS, SNS, a stubbed payment call), from a clone:

```sh
examples/make-shop-repo.sh /tmp/shop
curl -XPOST localhost:8895/api/repos -d '{"path":"/tmp/shop"}'
```

## Test a branch's changes with Wizualizer

The Wizualizer recorder is built into Verilizer (the installer puts it in `~/.local/share/verilizer/recorder`); there is
nothing else to install. It runs on Python 3.12+: the repo's own `.venv` for Python tests; for Java tests the Python on your
machine, or one mise provides by itself when you have none. Ask the agent:
"Write temporary tests for this branch's changes and run Wizualizer." It finds the entry points that reach the changed code
(`changed_entrypoints`), writes tests through them, and records them (`wiz_add_test`, `wiz_run`). The tests stay in Verilizer's home, never in
the repo or the PR. The **Wizualizer** tab lists each run for the picked branch (when, which changes, passed/failed) and shows Wizualizer's
own page per test. Python (pytest) and Java (JUnit) tests.

## Java repos

Maven or Gradle, wrapper or not, single or multi-module, Spring Boot or a plain main class. Install
[mise](https://mise.jdx.dev) (`brew install mise` on a Mac, `curl https://mise.run | sh` on Linux); no JDK, Maven or
Gradle is needed besides it. Verilizer reads the JDK and build tool versions from the repo, builds `java: {}` services in
Docker on the matching JDK image with dependencies cached between starts, and has mise provide the same JDK for
Wizualizer tests. How it works and what is not supported: `docs/java.md`. Two sample repos to try it:
`examples/make-java-repos.sh /tmp/java` (Maven multi-module on JDK 17, Gradle Kotlin DSL on JDK 21).

## A repo that already has verilizer.yaml

A colleague who pulls a repo with `verilizer.yaml` needs no agent:

1. Install it (the line at the top), then `verilizer start`.
2. Add the repo once: `curl -XPOST localhost:8895/api/repos -d '{"path":"/path/to/repo"}'`.
3. Pick the branch. Verilizer checks it out into its own worktree (your working tree is never touched), builds the
   services the branch changed against the default branch, and starts them with floci. Presets and saved
   scenarios from the file show up on the left; run a scenario to see pass or fail per step.

Export any `${secret.NAME}` values the file uses before `verilizer start`.

## Layout

- `server/` runner, HTTP API and live events (Node, TypeScript). Serves the screen.
- `web/` the screen (plain ES modules, light and dark).
- `mcp/` the MCP server and repo analysis.
- `examples/` the sample shop repo.
- `docs/` the mock-up and `CONTRACT.md`, the agreement between the pieces.
- `bin/verilizer.mjs` the `verilizer` command; `install.sh` the installer it runs for `verilizer update`.

## Work on Verilizer itself

From a clone: `npm run setup`, then `npm start` (or `node bin/verilizer.mjs start`).

## Checks

```sh
npm test                                  # unit tests of all three pieces, plus web typecheck
npm run test:ui --prefix web              # the screen against a fake server (Playwright)
npm run test:real --prefix web            # the screen against the real server, Docker and floci
npm run test:e2e --prefix server          # the runner against Docker and floci
```

On a host that cannot load AppArmor profiles (an unprivileged LXC), add `VERILIZER_APPARMOR_SHIM=1`; nothing else needs it.
