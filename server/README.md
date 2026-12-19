# Verilizer server

Runs one branch of a repo as an environment: its own git worktree, the services the branch touches (built from
the repo's Dockerfiles), and every resource (Postgres, SQS, SNS, S3) from [floci](https://floci.io). HTTP API and
live events as in `docs/CONTRACT.md`; serves `web/` at `/` when it has a build.

## Run

From a clone this needs Node 22+, git and Docker (an installed Verilizer brings its own Node).

```sh
cd server && npm install && npm run build
npm start                       # http://127.0.0.1:8895
```

Try it with the sample repo (branches `main` and `feature/gift-note`):

```sh
../examples/make-shop-repo.sh /tmp/shop
curl -XPOST localhost:8895/api/repos -d '{"path":"/tmp/shop"}'
curl -XPOST localhost:8895/api/envs  -d '{"repo":"shop","branch":"main"}'
curl -N localhost:8895/api/envs/shop--main/events
```

## Settings (environment variables)

- `VERILIZER_PORT` (8895), `VERILIZER_HOST` (127.0.0.1)
- `VERILIZER_HOME` (`~/.verilizer`): repo list and env worktrees
- `VERILIZER_FLOCI_IMAGE` (`floci/floci:2.7.0`), `VERILIZER_EDGE_IMAGE` (`node:22-alpine`)
- `VERILIZER_BUILDER`: build with this buildx builder instead of `docker build`
- `VERILIZER_WIZ`: an outside `wiz` command to use instead of the recorder built into Verilizer (`recorder/`; never needed). A Python project with no `.venv` records in a virtualenv Verilizer makes for it in `VERILIZER_HOME/tools/venvs` (pytest plus its `requirements*.txt`), from `VERILIZER_PYTHON` or the first `python3.14`…`python3` on the PATH that is 3.12+, else a Python 3.13 that mise installs. Runs and temporary tests live in `VERILIZER_HOME/wizualizer/`.
- `VERILIZER_MISE`: the mise command that provides the JDK and Maven/Gradle for Java Wizualizer runs (default: `mise` on the PATH, else `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, else Verilizer's own copy, downloaded into `VERILIZER_HOME/tools/mise` the first time). See `docs/java.md`.
- `${secret.NAME}` in verilizer.yaml is read from the server's own environment.

`VERILIZER_APPARMOR_SHIM=1` is a dev shim, only for hosts that cannot load AppArmor profiles (an unprivileged LXC,
like the homelab box). It starts containers with `apparmor=unconfined`, gives floci a private socket (mode 0600)
that adds that option to the containers floci starts, and builds with a BuildKit container. Off by default; Macs
and normal Linux never need it.

## Test

```sh
npm test               # unit + thin API tests, no Docker
npm run test:e2e       # real Docker + floci with examples/shop (add VERILIZER_APPARMOR_SHIM=1 on the homelab box)
```

Stopping the server (Ctrl-C) removes every env's containers, networks, volumes and worktrees.
