"""Which Gradle project a module folder is: asked from Gradle, not guessed from the folder.

A settings script may give a project another folder (`project(':coreLib').projectDir =
file('modules/core')`), so `modules/core` is `:coreLib`, not `:modules:core`. Gradle lists its
projects with their folders through a small init script; the answer is kept per build root for
the rest of the run. If Gradle cannot say, the folder guess stays. WIZ_GRADLE_PROJECT overrides.
"""

from __future__ import annotations

import dataclasses
import hashlib
import os
import subprocess
from collections.abc import Callable
from pathlib import Path

from .project import Build, cache_dir

MARKER = "WIZPROJECT "
LIST_TIMEOUT_S = 600  # a cold first run may download Gradle and the build's settings plugins

# Prints every project of the main build with its folder once the settings are read. Runs with
# the configuration cache off (a cache hit would skip settingsEvaluated) and configure-on-demand,
# so only the root project is configured for `help`.
PROJECTS_INIT_SCRIPT = """\
// wizualizer: lists the build's projects and their folders. Safe to delete; wiz writes it again.
if (gradle.parent == null) {
  gradle.settingsEvaluated { settings ->
    def walk
    walk = { d ->
      println "WIZPROJECT ${d.path}\\t${d.projectDir.canonicalPath}"
      d.children.each { walk(it) }
    }
    walk(settings.rootProject)
  }
}
"""

_known: dict[tuple, dict[Path, str]] = {}


def with_project(build: Build, jdk: Path, extra_args: list[str],
                 progress: Callable[[str], None] | None = None) -> Build:
    """`build` with its Gradle project path filled in: WIZ_GRADLE_PROJECT, else what Gradle says."""
    if build.tool != "gradle":
        return build
    override = os.environ.get("WIZ_GRADLE_PROJECT", "").strip()
    if override:
        return dataclasses.replace(build, project=override if override.startswith(":") else f":{override}")
    if build.module == build.root:
        return build  # the root project is always ":"
    key = (build.root, build.executable, tuple(extra_args))
    if key not in _known:
        if progress:
            progress("Gradle: reading the build's projects")
        _known[key] = list_projects(build, jdk, extra_args)
    project = _known[key].get(build.module.resolve())
    return dataclasses.replace(build, project=project) if project else build


def list_projects(build: Build, jdk: Path, extra_args: list[str]) -> dict[Path, str]:
    """Project folder -> project path for the build's projects; {} if Gradle cannot say."""
    cmd = [build.executable, "--console=plain", "--no-scan", "--no-configuration-cache", "--configure-on-demand",
           *extra_args, "--init-script", str(projects_init_script()), "-q", "help"]
    try:
        done = subprocess.run(cmd, cwd=build.root, env={**os.environ, "JAVA_HOME": str(jdk)}, capture_output=True,
                              stdin=subprocess.DEVNULL, text=True, errors="replace", timeout=LIST_TIMEOUT_S)
    except (OSError, subprocess.TimeoutExpired):
        return {}
    return parse_projects(done.stdout)


def parse_projects(output: str) -> dict[Path, str]:
    """`WIZPROJECT <path>\\t<folder>` lines from the init script -> {folder: path}."""
    found: dict[Path, str] = {}
    for line in output.splitlines():
        if line.startswith(MARKER) and "\t" in line:
            path, folder = line[len(MARKER):].split("\t", 1)
            found[Path(folder.strip())] = path.strip()
    return found


def projects_init_script() -> Path:
    """PROJECTS_INIT_SCRIPT, written once to a stable path in the user's cache."""
    digest = hashlib.sha256(PROJECTS_INIT_SCRIPT.encode()).hexdigest()[:12]
    path = cache_dir() / "gradle" / f"wiz-projects-{digest}.gradle"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".tmp{os.getpid()}")
        tmp.write_text(PROJECTS_INIT_SCRIPT, encoding="utf-8")
        tmp.replace(path)
    return path
