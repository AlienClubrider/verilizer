import { parse as parseYaml } from "yaml";
import { baseName, dirOf, finding, isInside, joinRel, type RepoFile, type RepoFiles } from "./files.js";
import type { BuildInfo, Finding, JavaBuild, Language, Service, Unknown } from "./types.js";

const MANIFESTS: Record<string, Language> = {
  "pom.xml": "java", "build.gradle": "java", "build.gradle.kts": "java",
  "go.mod": "go",
  "pyproject.toml": "python", "requirements.txt": "python", "setup.py": "python", "Pipfile": "python",
  "package.json": "node",
};
const LANG_ORDER: Language[] = ["java", "go", "python", "node"];
const NOT_SERVICE_DIR = /(^|\/)(tests?|e2e|docs?|scripts|fixtures|testdata|__tests__)(\/|$)/;

const FRAMEWORKS: Record<Language, Array<[RegExp, string]>> = {
  java: [[/spring-boot/, "spring-boot"], [/quarkus/, "quarkus"], [/micronaut/, "micronaut"]],
  node: [[/"@nestjs\/core"/, "nestjs"], [/"fastify"/, "fastify"], [/"express"/, "express"], [/"koa"/, "koa"], [/"@hapi\/hapi"/, "hapi"], [/"next"/, "next"]],
  python: [[/\bfastapi\b/i, "fastapi"], [/\bflask\b/i, "flask"], [/\bdjango\b/i, "django"]],
  go: [[/gin-gonic\/gin/, "gin"], [/labstack\/echo/, "echo"], [/go-chi\/chi/, "chi"]],
  unknown: [],
};
const DEFAULT_PORT: Record<string, number> = {
  "spring-boot": 8080, quarkus: 8080, micronaut: 8080, fastapi: 8000, flask: 5000, django: 8000, express: 3000,
  fastify: 3000, koa: 3000, nestjs: 3000,
};

export interface ServiceScan {
  services: Service[];
  unknowns: Unknown[];
  composeFiles: string[];
  /** Compose image services (postgres, redis...) for the resource pass. */
  composeImages: Array<Finding & { image: string; dependents: string[] }>;
}

function text(f: RepoFile | undefined): string {
  return f ? f.lines.join("\n") : "";
}

function lineOf(f: RepoFile, re: RegExp): number {
  return f.lines.findIndex((l) => re.test(l));
}

function isAggregator(dir: string, repo: RepoFiles): boolean {
  const pkg = repo.byRel.get(joinRel(dir, "package.json"));
  if (pkg && /"workspaces"\s*:/.test(text(pkg))) return true;
  const pom = repo.byRel.get(joinRel(dir, "pom.xml"));
  if (pom && /<modules>/.test(text(pom)) && /<packaging>\s*pom\s*<\/packaging>/.test(text(pom))) return true;
  if (repo.byRel.has(joinRel(dir, "settings.gradle")) || repo.byRel.has(joinRel(dir, "settings.gradle.kts"))) {
    const s = text(repo.byRel.get(joinRel(dir, "settings.gradle")) ?? repo.byRel.get(joinRel(dir, "settings.gradle.kts")));
    if (/\binclude\b/.test(s)) return true;
  }
  return false;
}

export function findServices(repo: RepoFiles, repoName: string): ServiceScan {
  const unknowns: Unknown[] = [];
  const byDir = new Map<string, { lang: Language; manifest: string }>();
  for (const f of repo.files) {
    const lang = MANIFESTS[baseName(f.rel)];
    if (!lang) continue;
    const dir = dirOf(f.rel);
    if (dir !== "." && NOT_SERVICE_DIR.test(dir)) continue;
    const cur = byDir.get(dir);
    if (!cur || LANG_ORDER.indexOf(lang) < LANG_ORDER.indexOf(cur.lang)) byDir.set(dir, { lang, manifest: f.rel });
  }
  let dirs = [...byDir.keys()].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  if (dirs.length > 1 && dirs.includes(".")) {
    const root = byDir.get(".")!;
    const rootFramework = detectFramework(root.lang, ".", repo);
    if (isAggregator(".", repo) || !rootFramework) dirs = dirs.filter((d) => d !== ".");
  }
  const kept: string[] = [];
  for (const d of dirs) {
    if (kept.some((k) => k !== "." && isInside(d, k))) continue; // nested module of a kept service
    if (isAggregator(d, repo) && dirs.some((o) => o !== d && isInside(o, d))) continue;
    kept.push(d);
  }

  const compose = scanCompose(repo);
  // a Java module with no main class and no framework is a library the other modules use, not a service
  const libraries = kept.filter((dir) => {
    const { lang } = byDir.get(dir)!;
    if (lang !== "java" || detectFramework(lang, dir, repo) || compose.byPath.has(dir)) return false;
    return !serviceFiles(dir, repo).some((f) => f.rel.endsWith(".java") && f.lines.some((l) => /\bstatic\s+void\s+main\s*\(/.test(l)));
  });
  for (const dir of libraries) {
    unknowns.push({ service: dir === "." ? repoName : baseName(dir), what: "library module", why: `${dir} has no main class and no framework: a library the other modules build with, so it is not listed as a service.`, file: byDir.get(dir)!.manifest, line: 1 });
  }
  const services: Service[] = kept.filter((d) => !libraries.includes(d)).map((dir) => {
    const { lang, manifest } = byDir.get(dir)!;
    const framework = detectFramework(lang, dir, repo);
    const name = dir === "." ? repoName : baseName(dir);
    const build = buildInfo(lang, framework, dir, manifest, repo, unknowns, name);
    const c = compose.byPath.get(dir);
    if (c) {
      build.compose = c;
      if (build.container === "none") build.container = "compose";
    }
    return { name, path: dir, language: lang, ...(framework ? { framework } : {}), manifest, build };
  });
  if (services.length === 0) {
    unknowns.push({ what: "services", why: "No build manifest (pom.xml, build.gradle, package.json, pyproject.toml, requirements.txt, go.mod) was found." });
  }
  return { services, unknowns, composeFiles: compose.files, composeImages: compose.images };
}

function detectFramework(lang: Language, dir: string, repo: RepoFiles): string | undefined {
  const manifests = Object.keys(MANIFESTS).filter((m) => MANIFESTS[m] === lang).map((m) => text(repo.byRel.get(joinRel(dir, m)))).join("\n");
  for (const [re, fw] of FRAMEWORKS[lang]) if (re.test(manifests)) return fw;
  return undefined;
}

function serviceFiles(dir: string, repo: RepoFiles, all: Service[] | null = null): RepoFile[] {
  return repo.files.filter((f) => isInside(f.rel, dir) && !(all ?? []).some((s) => s.path !== dir && s.path !== "." && isInside(f.rel, s.path) && isInside(s.path, dir)));
}

function buildInfo(lang: Language, framework: string | undefined, dir: string, manifest: string, repo: RepoFiles, unknowns: Unknown[], name: string): BuildInfo {
  const build: BuildInfo = { container: "none" };
  const files = serviceFiles(dir, repo);
  const has = (n: string) => repo.byRel.has(joinRel(dir, n));

  // Existing Dockerfile in the service folder
  const dockerfile = files.find((f) => dirOf(f.rel) === dir && /^(Dockerfile|.*\.Dockerfile)$/.test(baseName(f.rel)));
  if (dockerfile) {
    build.container = "dockerfile";
    build.dockerfile = dockerfile.rel;
    const cmd = lastIndex(dockerfile.lines, /^\s*(CMD|ENTRYPOINT)\b/i);
    if (cmd >= 0) {
      build.startCommand = dockerfile.lines[cmd].trim().replace(/^(CMD|ENTRYPOINT)\s+/i, "");
      build.startFrom = finding(dockerfile, cmd);
    }
    const expose = lineOf(dockerfile, /^\s*EXPOSE\s+\d+/i);
    if (expose >= 0) build.port = { value: Number(/EXPOSE\s+(\d+)/i.exec(dockerfile.lines[expose])![1]), ...finding(dockerfile, expose) };
  }

  // Procfile
  const procfile = repo.byRel.get(joinRel(dir, "Procfile"));
  if (procfile) {
    const i = lineOf(procfile, /^\s*(web|worker)\s*:/);
    if (i >= 0) {
      build.procfile = finding(procfile, i);
      if (!build.startCommand) {
        build.startCommand = procfile.lines[i].replace(/^\s*\w+\s*:\s*/, "").trim();
        build.startFrom = finding(procfile, i);
      }
    }
  }

  if (lang === "java") javaBuild(build, dir, manifest, repo, has, files);
  else if (lang === "node") nodeBuild(build, framework, dir, repo, has, files);
  else if (lang === "python") pythonBuild(build, framework, dir, repo, has, files);
  else if (lang === "go") {
    build.buildTool = "go";
    build.buildCommand = "go build -o app .";
    build.startCommand ??= "./app";
  }

  if (!build.port) {
    const p = portFromCode(lang, files);
    if (p) build.port = p;
    else if (framework && DEFAULT_PORT[framework]) build.port = { value: DEFAULT_PORT[framework], file: "", line: 0, text: `${framework} default` };
  }
  if (!build.startCommand) unknowns.push({ service: name, what: "start command", why: "No Dockerfile CMD, Procfile, start script or known framework entry file was found." });
  if (!build.port && framework) unknowns.push({ service: name, what: "port", why: "No listen port was found in code, config or Dockerfile." });
  if (!framework) unknowns.push({ service: name, what: "framework", why: `No known ${lang} web framework in ${manifest}; it may be a worker or a library rather than an HTTP service.` });
  if (build.java?.dockerfileNeedsJar) unknowns.push({ service: name, what: "Dockerfile needs a prebuilt jar", why: `${build.dockerfile} copies a jar from target/ or build/libs/ that a clean checkout does not have; use java: {} in verilizer.yaml so Verilizer builds it.`, file: build.dockerfile });
  if (build.java?.mainProblem) unknowns.push({ service: name, what: "main class", why: build.java.mainProblem });
  return build;
}

function lastIndex(lines: string[], re: RegExp): number {
  for (let i = lines.length - 1; i >= 0; i--) if (re.test(lines[i])) return i;
  return -1;
}

function javaBuild(build: BuildInfo, dir: string, manifest: string, repo: RepoFiles, has: (n: string) => boolean, files: RepoFile[]) {
  const m = repo.byRel.get(manifest)!;
  const maven = manifest.endsWith("pom.xml");
  const root = javaBuildRoot(dir, maven, repo);
  const wrapper = repo.byRel.has(joinRel(root, maven ? "mvnw" : "gradlew"));
  const module = root === dir ? "" : root === "." ? dir : dir.slice(root.length + 1);
  const java: JavaBuild = { buildRoot: root, wrapper };
  const tv = javaToolVersion(root, dir, maven, repo);
  if (tv) java.toolVersion = tv;
  const main = javaMain(dir, repo, files);
  if ("value" in main) java.main = main; else java.mainProblem = main.problem;
  build.java = java;
  if (maven) {
    build.buildTool = "maven";
    build.buildCommand = `${wrapper ? "./mvnw" : "mvn"} -q -DskipTests ${module ? `-pl ${module} -am ` : ""}package`;
    build.startCommand ??= "java -jar target/*.jar";
    const v = lineOf(m, /<(java\.version|maven\.compiler\.release|maven\.compiler\.source)>/);
    if (v >= 0) build.runtimeVersion = { value: /<[^>]+>\s*([^<]+)</.exec(m.lines[v])![1].trim(), ...finding(m, v) };
  } else {
    build.buildTool = "gradle";
    build.buildCommand = `${wrapper ? "./gradlew" : "gradle"} -q ${module ? `:${module.replace(/\//g, ":")}:` : ""}bootJar -x test`;
    build.startCommand ??= "java -jar $(ls build/libs/*.jar | grep -v plain)";
    for (const f of [m, repo.byRel.get(joinRel(root, "build.gradle.kts")), repo.byRel.get(joinRel(root, "build.gradle"))]) {
      const v = f ? lineOf(f, /(JavaLanguageVersion\.of\(|jvmToolchain\(|JavaVersion\.VERSION_|sourceCompatibility)/) : -1;
      const mm = v >= 0 ? /(?:of\(\s*["']?|jvmToolchain\(\s*|VERSION_|=\s*['"]?)(\d+)/.exec(f!.lines[v]) : null;
      if (mm) { build.runtimeVersion = { value: mm[1], ...finding(f!, v) }; break; }
    }
  }
  if (!build.runtimeVersion && maven) {
    // a parent pom in the build, or Spring Boot's parent (java.version 17 for Boot 3)
    for (let d: string | null = dir === "." ? null : dirOf(dir); d !== null; d = d === "." ? null : dirOf(d)) {
      const p = repo.byRel.get(joinRel(d, "pom.xml"));
      const v = p ? lineOf(p, /<(java\.version|maven\.compiler\.release|maven\.compiler\.source)>/) : -1;
      if (p && v >= 0) { build.runtimeVersion = { value: /<[^>]+>\s*([^<]+)</.exec(p.lines[v])![1].trim(), ...finding(p, v) }; break; }
    }
    const boot = lineOf(m, /<artifactId>\s*spring-boot-starter-parent\s*<\/artifactId>/);
    const ver = boot >= 0 ? m.lines.slice(boot, boot + 4).map((l) => /<version>\s*(\d+)\./.exec(l)?.[1]).find(Boolean) : undefined;
    if (!build.runtimeVersion && ver) build.runtimeVersion = { value: Number(ver) >= 3 ? "17" : "1.8", ...finding(m, boot), text: `Spring Boot ${ver} parent default` };
  }
  // pin files (nearest folder first) win: .java-version, .tool-versions, .sdkmanrc, mise.toml
  const pin = javaPin(dir, "java", repo);
  if (pin) build.runtimeVersion = pin;
  if (build.dockerfile) {
    const df = repo.byRel.get(build.dockerfile)!;
    const builds = df.lines.some((l) => /^\s*RUN\b.*\b(mvn|mvnw|gradle|gradlew)\b/.test(l));
    if (!builds && df.lines.some((l) => /^\s*(COPY|ADD)\b.*\b(target|build\/libs)\//.test(l))) java.dockerfileNeedsJar = true;
  }
  if (!build.startFrom) build.startFrom = { file: manifest, line: 0, text: `${build.buildTool} build output (fat jar)` };
  if (!build.port) {
    for (const f of files.filter((x) => /application[^/]*\.(properties|ya?ml)$/.test(x.rel))) {
      const i = f.rel.endsWith(".properties") ? lineOf(f, /^\s*server\.port\s*[=:]/) : yamlServerPort(f);
      if (i >= 0) {
        const mm = /(\d{2,5})\s*}?\s*$/.exec(f.lines[i]);
        if (mm) { build.port = { value: Number(mm[1]), ...finding(f, i) }; break; }
      }
    }
  }
}

/** The folder the Java build runs in: the highest pom.xml that lists the module, or the highest settings.gradle(.kts). */
function javaBuildRoot(dir: string, maven: boolean, repo: RepoFiles): string {
  let root = dir;
  for (let d = dir; d !== "."; ) {
    d = dirOf(d);
    if (maven) {
      const p = repo.byRel.get(joinRel(d, "pom.xml"));
      const listed = p ? [...text(p).replace(/<!--[\s\S]*?-->/g, "").matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)].map((x) => normalise(d, x[1].replace(/\/pom\.xml$/, ""))) : [];
      if (listed.some((x) => x === root || isInside(dir, x))) root = d;
    } else if (repo.byRel.has(joinRel(d, "settings.gradle")) || repo.byRel.has(joinRel(d, "settings.gradle.kts"))) root = d;
  }
  return root;
}

function javaPin(dir: string, tool: "java" | "maven" | "gradle", repo: RepoFiles): (Finding & { value: string }) | undefined {
  for (let d: string | null = dir; d !== null; d = d === "." ? null : dirOf(d)) {
    for (const name of [".mise.toml", "mise.toml", ".tool-versions", ".sdkmanrc", ".java-version"]) {
      const f = repo.byRel.get(joinRel(d, name));
      if (!f) continue;
      const re = name.endsWith("mise.toml") ? new RegExp(`^\\s*"?${tool}"?\\s*=\\s*\\[?\\s*["']([^"']+)`)
        : name === ".tool-versions" ? new RegExp(`^\\s*${tool}\\s+(\\S+)`)
        : name === ".sdkmanrc" ? new RegExp(`^\\s*${tool}\\s*=\\s*(\\S+)`)
        : tool === "java" ? /^\s*(\S+)/ : null;
      const i = re ? lineOf(f, re) : -1;
      if (i >= 0) return { value: re!.exec(f.lines[i])![1], ...finding(f, i) };
    }
  }
  return undefined;
}

function javaToolVersion(root: string, dir: string, maven: boolean, repo: RepoFiles): (Finding & { value: string }) | undefined {
  const props = repo.byRel.get(joinRel(root, maven ? ".mvn/wrapper/maven-wrapper.properties" : "gradle/wrapper/gradle-wrapper.properties"));
  const re = maven ? /apache-maven-([\d.]+)-bin/ : /gradle-([\d.]+(?:-rc-\d+)?)-(?:bin|all)\.zip/;
  const i = props ? lineOf(props, re) : -1;
  if (props && i >= 0) return { value: re.exec(props.lines[i])![1], ...finding(props, i) };
  return javaPin(dir, maven ? "maven" : "gradle", repo);
}

/** The class the service starts from: mainClass / start-class in the build file, the @SpringBootApplication class, or the only main(). */
function javaMain(dir: string, repo: RepoFiles, files: RepoFile[]): (Finding & { value: string }) | { problem: string } {
  for (const b of ["pom.xml", "build.gradle", "build.gradle.kts"]) {
    const f = repo.byRel.get(joinRel(dir, b));
    const i = f ? lineOf(f, /<(mainClass|start-class)>\s*[\w.$]+|\bmainClass(Name)?(\.set\(\s*|\s*=\s*)["'][\w.$]+/) : -1;
    if (f && i >= 0) return { value: /<(?:mainClass|start-class)>\s*([\w.$]+)|["']([\w.$]+)["']/.exec(f.lines[i])!.slice(1).find(Boolean)!, ...finding(f, i) };
  }
  const src = files.filter((f) => f.rel.endsWith(".java") && isInside(f.rel, joinRel(dir, "src/main/java")));
  const cls = (f: RepoFile) => {
    const pkg = f.lines.map((l) => /^\s*package\s+([\w.]+)\s*;/.exec(l)?.[1]).find(Boolean);
    const name = baseName(f.rel).replace(/\.java$/, "");
    return pkg ? `${pkg}.${name}` : name;
  };
  const boot = src.find((f) => f.lines.some((l) => /@SpringBootApplication\b/.test(l)));
  if (boot) return { value: cls(boot), ...finding(boot, lineOf(boot, /@SpringBootApplication\b/)) };
  const MAIN = /\bstatic\s+void\s+main\s*\(\s*(final\s+)?String\s*(\[\]|\.\.\.)/;
  const mains = src.filter((f) => f.lines.some((l) => MAIN.test(l)));
  if (mains.length === 1) return { value: cls(mains[0]), ...finding(mains[0], lineOf(mains[0], MAIN)) };
  if (!mains.length) return { problem: "No @SpringBootApplication class and no main method in src/main/java." };
  return { problem: `${mains.length} classes have a main method (${mains.map(cls).join(", ")}); name one with java: { main: ... }.` };
}

function yamlServerPort(f: RepoFile): number {
  let inServer = false;
  for (let i = 0; i < f.lines.length; i++) {
    const l = f.lines[i];
    if (/^server:\s*$/.test(l)) { inServer = true; continue; }
    if (/^\S/.test(l)) inServer = false;
    if (inServer && /^\s+port:\s*/.test(l)) return i;
  }
  return -1;
}

function nodeBuild(build: BuildInfo, framework: string | undefined, dir: string, repo: RepoFiles, has: (n: string) => boolean, files: RepoFile[]) {
  const pkgFile = repo.byRel.get(joinRel(dir, "package.json"))!;
  let pkg: { scripts?: Record<string, string>; main?: string; engines?: { node?: string } } = {};
  try { pkg = JSON.parse(text(pkgFile)); } catch { /* keep empty */ }
  const pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : "npm";
  build.buildTool = pm;
  build.buildCommand = `${pm === "npm" ? (has("package-lock.json") ? "npm ci" : "npm install") : `${pm} install`}${pkg.scripts?.build ? ` && ${pm} run build` : ""}`;
  if (pkg.engines?.node) {
    const i = lineOf(pkgFile, /"node"\s*:/);
    build.runtimeVersion = { value: pkg.engines.node, ...finding(pkgFile, Math.max(i, 0)) };
  } else if (repo.byRel.has(joinRel(dir, ".nvmrc"))) {
    const f = repo.byRel.get(joinRel(dir, ".nvmrc"))!;
    build.runtimeVersion = { value: f.lines[0].trim(), ...finding(f, 0) };
  }
  if (build.startCommand) return;
  if (pkg.scripts?.start) {
    build.startCommand = `${pm} start`;
    build.startFrom = finding(pkgFile, lineOf(pkgFile, /"start"\s*:/));
    return;
  }
  const entry = pkg.main ?? ["server.js", "index.js", "app.js", "src/index.js", "src/server.js", "src/main.js"].find((n) => has(n));
  if (entry) {
    build.startCommand = `node ${entry}`;
    const i = lineOf(pkgFile, /"main"\s*:/);
    build.startFrom = i >= 0 ? finding(pkgFile, i) : { file: joinRel(dir, entry), line: 0, text: "conventional entry file" };
  }
  void framework; void files;
}

function pythonBuild(build: BuildInfo, framework: string | undefined, dir: string, repo: RepoFiles, has: (n: string) => boolean, files: RepoFile[]) {
  const pyproject = text(repo.byRel.get(joinRel(dir, "pyproject.toml")));
  if (has("uv.lock")) { build.buildTool = "uv"; build.buildCommand = "uv sync --frozen"; }
  else if (/\[tool\.poetry\]/.test(pyproject)) { build.buildTool = "poetry"; build.buildCommand = "poetry install --no-root"; }
  else { build.buildTool = "pip"; build.buildCommand = has("requirements.txt") ? "pip install -r requirements.txt" : "pip install ."; }
  const pv = repo.byRel.get(joinRel(dir, ".python-version")) ?? repo.byRel.get(joinRel(dir, "runtime.txt"));
  if (pv) build.runtimeVersion = { value: pv.lines[0].trim(), ...finding(pv, 0) };
  else {
    const pp = repo.byRel.get(joinRel(dir, "pyproject.toml"));
    const i = pp ? lineOf(pp, /requires-python\s*=/) : -1;
    if (pp && i >= 0) build.runtimeVersion = { value: /=\s*["']([^"']+)/.exec(pp.lines[i])?.[1] ?? "", ...finding(pp, i) };
  }
  if (build.startCommand) return;
  const py = files.filter((f) => f.rel.endsWith(".py"));
  const mod = (f: RepoFile) => f.rel.slice(dir === "." ? 0 : dir.length + 1).replace(/\.py$/, "").replace(/\//g, ".");
  const reqs = text(repo.byRel.get(joinRel(dir, "requirements.txt"))) + pyproject;
  const port = (framework && DEFAULT_PORT[framework]) || 8000;
  for (const f of py) {
    const fa = framework === "fastapi" ? lineOf(f, /^(\w+)\s*=\s*FastAPI\(/) : -1;
    if (fa >= 0) {
      const v = /^(\w+)/.exec(f.lines[fa])![1];
      build.startCommand = `uvicorn ${mod(f)}:${v} --host 0.0.0.0 --port ${port}`;
      build.startFrom = finding(f, fa);
      return;
    }
    const fl = framework === "flask" ? lineOf(f, /^(\w+)\s*=\s*Flask\(/) : -1;
    if (fl >= 0) {
      const v = /^(\w+)/.exec(f.lines[fl])![1];
      build.startCommand = /gunicorn/i.test(reqs) ? `gunicorn -b 0.0.0.0:${port} ${mod(f)}:${v}` : `flask --app ${mod(f)}:${v} run --host 0.0.0.0 --port ${port}`;
      build.startFrom = finding(f, fl);
      return;
    }
  }
  if (framework === "django" && has("manage.py")) {
    build.startCommand = `python manage.py runserver 0.0.0.0:${port}`;
    build.startFrom = { file: joinRel(dir, "manage.py"), line: 0, text: "django manage.py" };
    return;
  }
  const main = py.find((f) => f.lines.some((l) => /^if __name__ == ["']__main__["']/.test(l)));
  if (main) {
    build.startCommand = `python ${main.rel.slice(dir === "." ? 0 : dir.length + 1)}`;
    build.startFrom = finding(main, lineOf(main, /^if __name__/));
  }
}

function portFromCode(lang: Language, files: RepoFile[]): BuildInfo["port"] | undefined {
  const pats: Record<string, RegExp[]> = {
    node: [/\.listen\(\s*(?:\{\s*port\s*:\s*)?(\d{2,5})\b/, /\bPORT\b\)?\s*(?:\|\||\?\?)\s*['"]?(\d{2,5})/, /\.listen\(\s*\{[^}]*\bport\s*:\s*(\d{2,5})/],
    python: [/\.run\([^)]*\bport\s*=\s*(\d{2,5})/, /--port[ =](\d{2,5})/, /-b\s+[\d.]*:(\d{2,5})/, /getenv\(\s*["']PORT["']\s*,\s*["']?(\d{2,5})/],
    go: [/ListenAndServe\(\s*["'][^:"']*:(\d{2,5})/, /\.Run\(\s*["']:(\d{2,5})/],
    // plain main classes: JDK HttpServer, Javalin, Spark and friends
    java: [/"PORT"\s*\)?\s*,\s*"(\d{2,5})"/, /InetSocketAddress\(\s*(\d{2,5})\s*\)/, /\.start\(\s*(\d{2,5})\s*\)/, /\bport\(\s*(\d{2,5})\s*\)/],
  };
  for (const re of pats[lang] ?? []) {
    for (const f of files) {
      if (!/\.(js|mjs|cjs|ts|mts|py|go|java)$/.test(f.rel)) continue;
      const i = f.lines.findIndex((l) => re.test(l));
      if (i >= 0) return { value: Number(re.exec(f.lines[i])![1]), ...finding(f, i) };
    }
  }
  return undefined;
}

interface ComposeScan {
  files: string[];
  byPath: Map<string, Finding & { service: string }>;
  images: Array<Finding & { image: string; dependents: string[] }>;
}

function scanCompose(repo: RepoFiles): ComposeScan {
  const out: ComposeScan = { files: [], byPath: new Map(), images: [] };
  for (const f of repo.files) {
    if (!/(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/.test(f.rel)) continue;
    let doc: { services?: Record<string, { build?: string | { context?: string }; image?: string; depends_on?: string[] | Record<string, unknown> }> };
    try { doc = parseYaml(text(f)); } catch { continue; }
    if (!doc?.services) continue;
    out.files.push(f.rel);
    const base = dirOf(f.rel);
    for (const [svc, def] of Object.entries(doc.services)) {
      const li = lineOf(f, new RegExp(`^\\s{1,4}${svc.replace(/[-.]/g, "\\$&")}:\\s*$`));
      const at = finding(f, Math.max(li, 0));
      const ctx = typeof def?.build === "string" ? def.build : def?.build?.context;
      if (ctx) {
        const p = normalise(base, ctx);
        out.byPath.set(p, { ...at, service: svc });
      } else if (def?.image) {
        const deps = Object.entries(doc.services).filter(([, d]) => {
          const dep = d?.depends_on;
          return Array.isArray(dep) ? dep.includes(svc) : dep ? svc in dep : false;
        }).map(([n, d]) => {
          const c = typeof d?.build === "string" ? d.build : d?.build?.context;
          return c ? normalise(base, c) : n;
        });
        out.images.push({ ...at, image: def.image, dependents: deps });
      }
    }
  }
  return out;
}

function normalise(base: string, p: string): string {
  const parts = (base === "." ? [] : base.split("/"));
  for (const seg of p.split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") parts.pop(); else parts.push(seg);
  }
  return parts.length ? parts.join("/") : ".";
}

export { serviceFiles };
