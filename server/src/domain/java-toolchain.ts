// Java toolchain: which JDK and which Maven or Gradle a Java module needs, read from the repo's own files,
// and how to provide them (mise tool specs for the host, Docker images and a Dockerfile for services).
// Pure rules only: every file is read through the RepoReader port.

export interface RepoReader {
  /** Text of a repo-relative file, or null when it does not exist. */
  read(rel: string): string | null;
  /** Repo-relative paths of the files under a folder (recursive, build output skipped), [] when missing. */
  files(dirRel: string): string[];
}

export type BuildTool = 'maven' | 'gradle';
export interface Pinned { value: string; from: string }

export interface JavaToolchain {
  tool: BuildTool;
  /** Folder the build runs in: the top pom.xml that lists the module, or the folder with settings.gradle(.kts). */
  buildRoot: string;
  /** The module itself ('.' = repo root). */
  module: string;
  /** mvnw / gradlew at the build root that can run (Gradle also needs gradle/wrapper/gradle-wrapper.jar). */
  wrapper: boolean;
  /** JDK feature version the code is built for, vendor when a pin file names one. */
  jdk: { major: number; vendor?: string; from: string };
  /** Maven or Gradle version, from the wrapper or a pin file; undefined = Verilizer's default. */
  toolVersion?: Pinned;
  /** Gradle project path of the module (":" for the root), guessed from its folder. */
  gradleProject?: string;
}

export const DEFAULT_JDK = 21;
export const DEFAULT_MAVEN = '3.9';
const defaultGradle = (jdk: number) => (jdk >= 25 ? '9' : '8');

const GRADLE_BUILD = ['build.gradle', 'build.gradle.kts'];
const GRADLE_SETTINGS = ['settings.gradle', 'settings.gradle.kts'];
const PIN_FILES = ['.mise.toml', 'mise.toml', '.tool-versions', '.sdkmanrc', '.java-version'];

const join = (dir: string, name: string) => (dir === '.' || dir === '' ? name : `${dir}/${name}`);
const parent = (dir: string) => (dir === '.' || !dir.includes('/') ? '.' : dir.slice(0, dir.lastIndexOf('/')));
const has = (r: RepoReader, dir: string, names: string[]) => names.some((n) => r.read(join(dir, n)) !== null);
/** dir, its parents, up to the repo root. */
function upFrom(dir: string): string[] {
  const out = [dir];
  while (out[out.length - 1] !== '.') out.push(parent(out[out.length - 1]));
  return out;
}

/** A JDK version as written anywhere ("1.8", "17", "17.0.9", "temurin-21.0.2+13", "21.0.1-tem") -> feature number. */
export function jdkMajor(text: string): number | null {
  const s = text.trim().replace(/^["']|["']$/g, '');
  const legacy = /(?:^|[^\d])1\.([5-8])(?:[^\d]|$)/.exec(s);
  if (legacy) return Number(legacy[1]);
  const m = /(?:^|[^\d.])(\d{1,2})(?:[.+_-]|$)/.exec(s) ?? /^(\d{1,2})/.exec(s);
  const n = m ? Number(m[1]) : NaN;
  return n >= 5 && n <= 40 ? n : null;
}

/** The vendor a pin names ("temurin-17", "corretto-21.0.1", "21.0.1-amzn" for SDKMAN), as mise calls it. */
function jdkVendor(text: string): string | undefined {
  const s = text.trim().toLowerCase();
  const lead = /^([a-z][a-z-]*?)-?\d/.exec(s)?.[1]?.replace(/-$/, '');
  const sdkman: Record<string, string> = { tem: 'temurin', amzn: 'corretto', zulu: 'zulu', librca: 'liberica', ms: 'microsoft', oracle: 'oracle', graal: 'graalvm', graalce: 'graalvm-community', sapmchn: 'sapmachine', sem: 'semeru' };
  const tail = /-([a-z]+)$/.exec(s)?.[1];
  const known = ['temurin', 'corretto', 'zulu', 'liberica', 'microsoft', 'oracle', 'graalvm', 'graalvm-community', 'sapmachine', 'semeru', 'openjdk', 'adoptopenjdk', 'dragonwell', 'kona', 'mandrel', 'jetbrains'];
  if (lead && known.includes(lead)) return lead === 'adoptopenjdk' ? 'temurin' : lead;
  if (tail && sdkman[tail]) return sdkman[tail];
  return undefined;
}

/** Tool versions named in pin files (.mise.toml, mise.toml, .tool-versions, .sdkmanrc, .java-version), nearest folder first. */
export function readPins(r: RepoReader, dir: string): { java?: Pinned; maven?: Pinned; gradle?: Pinned } {
  const out: { java?: Pinned; maven?: Pinned; gradle?: Pinned } = {};
  const set = (k: 'java' | 'maven' | 'gradle', value: string, from: string) => { if (!out[k] && value.trim()) out[k] = { value: value.trim(), from }; };
  for (const d of upFrom(dir)) {
    for (const name of PIN_FILES) {
      const rel = join(d, name);
      const text = r.read(rel);
      if (text === null) continue;
      if (name.endsWith('mise.toml')) {
        let inTools = false;
        for (const line of text.split('\n')) {
          const sec = /^\s*\[([^\]]+)\]/.exec(line);
          if (sec) { inTools = sec[1].trim() === 'tools'; continue; }
          const kv = inTools && /^\s*"?(java|maven|gradle)"?\s*=\s*(?:\[\s*)?["']([^"']+)["']/.exec(line);
          if (kv) set(kv[1] as 'java', kv[2], rel);
        }
      } else if (name === '.tool-versions') {
        for (const line of text.split('\n')) {
          const m = /^\s*(java|maven|gradle)\s+(\S+)/.exec(line.replace(/#.*/, ''));
          if (m) set(m[1] as 'java', m[2], rel);
        }
      } else if (name === '.sdkmanrc') {
        for (const line of text.split('\n')) {
          const m = /^\s*(java|maven|gradle)\s*=\s*(\S+)/.exec(line.replace(/#.*/, ''));
          if (m) set(m[1] as 'java', m[2], rel);
        }
      } else {
        set('java', text.split('\n')[0] ?? '', rel);
      }
    }
  }
  return out;
}

// ---------- build layout ----------

const MODULE_TAG = /<module>\s*([^<]+?)\s*<\/module>/g;
const stripXmlComments = (s: string) => s.replace(/<!--[\s\S]*?-->/g, '');

function mavenModules(r: RepoReader, dir: string, depth = 0): Set<string> {
  const pom = r.read(join(dir, 'pom.xml'));
  const out = new Set<string>();
  if (pom === null || depth > 8) return out;
  for (const m of stripXmlComments(pom).matchAll(MODULE_TAG)) {
    let sub = normalize(join(dir, m[1].replace(/\/pom\.xml$/, '')));
    if (sub.endsWith('.xml')) sub = parent(sub);
    out.add(sub);
    for (const s of mavenModules(r, sub, depth + 1)) out.add(s);
  }
  return out;
}

function normalize(p: string): string {
  const parts: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') parts.pop(); else parts.push(seg);
  }
  return parts.length ? parts.join('/') : '.';
}

/** Build tool, build root and wrapper of the module in `dir` (the folder with pom.xml or build.gradle). */
export function detectBuild(r: RepoReader, dir: string): Pick<JavaToolchain, 'tool' | 'buildRoot' | 'module' | 'wrapper' | 'gradleProject'> | null {
  let module: string | null = null;
  for (const d of upFrom(dir)) if (has(r, d, ['pom.xml', ...GRADLE_BUILD, ...GRADLE_SETTINGS])) { module = d; break; }
  if (module === null) return null;
  let gradle = has(r, module, [...GRADLE_BUILD, ...GRADLE_SETTINGS]);
  if (gradle && r.read(join(module, 'pom.xml')) !== null) gradle = r.read(join(module, 'gradlew')) !== null || r.read(join(module, 'mvnw')) === null;
  let root = module;
  for (const d of upFrom(module).slice(1)) {
    if (gradle && has(r, d, GRADLE_SETTINGS)) root = d;
    if (!gradle && r.read(join(d, 'pom.xml')) !== null && mavenModules(r, d).has(module)) root = d;
  }
  const tool: BuildTool = gradle ? 'gradle' : 'maven';
  const wrapper = gradle
    ? r.read(join(root, 'gradlew')) !== null && r.read(join(root, 'gradle/wrapper/gradle-wrapper.jar')) !== null
    : r.read(join(root, 'mvnw')) !== null && r.read(join(root, '.mvn/wrapper/maven-wrapper.properties')) !== null;
  const rel = module === root ? '' : root === '.' ? module : module.slice(root.length + 1);
  return { tool, buildRoot: root, module, wrapper, ...(gradle ? { gradleProject: rel ? `:${rel.replace(/\//g, ':')}` : ':' } : {}) };
}

/** Maven or Gradle version the wrapper downloads (distributionUrl), when there is a wrapper properties file. */
export function wrapperVersion(r: RepoReader, root: string, tool: BuildTool): Pinned | undefined {
  const rel = join(root, tool === 'maven' ? '.mvn/wrapper/maven-wrapper.properties' : 'gradle/wrapper/gradle-wrapper.properties');
  const text = r.read(rel);
  if (text === null) return undefined;
  const m = tool === 'maven' ? /apache-maven-([\d.]+(?:-[\w.]+)?)-bin/.exec(text) : /gradle-([\d.]+(?:-rc-\d+|-milestone-\d+)?)-(?:bin|all)\.zip/.exec(text);
  return m ? { value: m[1], from: rel } : undefined;
}

// ---------- JDK version from build files ----------

const POM_PROPS = ['maven.compiler.release', 'maven.compiler.source', 'maven.compiler.target', 'java.version', 'java.release', 'jdk.version', 'java.source.version'];

function pomJdk(r: RepoReader, module: string, root: string): { major: number; from: string } | null {
  // the module's pom, then the poms above it up to the build root: the nearest value wins, ${...} resolves anywhere in the chain
  const chain = upFrom(module).slice(0, upFrom(module).indexOf(root) + 1 || undefined)
    .map((d) => ({ rel: join(d, 'pom.xml'), text: r.read(join(d, 'pom.xml')) }))
    .filter((p): p is { rel: string; text: string } => p.text !== null)
    .map((p) => ({ ...p, text: stripXmlComments(p.text) }));
  const prop = (name: string): string | undefined => {
    for (const p of chain) {
      const props = /<properties>([\s\S]*?)<\/properties>/.exec(p.text)?.[1] ?? '';
      const m = new RegExp(`<${name.replace(/\./g, '\\.')}>\\s*([^<]+?)\\s*</`).exec(props);
      if (m) return m[1];
    }
    return undefined;
  };
  const resolve = (v: string, depth = 0): string => (depth < 5 && /\$\{([^}]+)\}/.test(v) ? resolve(v.replace(/\$\{([^}]+)\}/g, (_, k) => prop(k) ?? ''), depth + 1) : v);
  for (const p of chain) {
    const props = /<properties>([\s\S]*?)<\/properties>/.exec(p.text)?.[1] ?? '';
    for (const name of POM_PROPS) {
      const m = new RegExp(`<${name.replace(/\./g, '\\.')}>\\s*([^<]+?)\\s*</`).exec(props);
      const n = m ? jdkMajor(resolve(m[1])) : null;
      if (n) return { major: n, from: `${p.rel} (${name})` };
    }
    const plugin = /<artifactId>\s*maven-compiler-plugin\s*<\/artifactId>([\s\S]*?)<\/plugin>/.exec(p.text)?.[1] ?? '';
    for (const tag of ['release', 'source', 'target']) {
      const m = new RegExp(`<${tag}>\\s*([^<]+?)\\s*</${tag}>`).exec(plugin);
      const n = m ? jdkMajor(resolve(m[1])) : null;
      if (n) return { major: n, from: `${p.rel} (maven-compiler-plugin ${tag})` };
    }
  }
  // Spring Boot's parent sets java.version: 17 for Boot 3+, 1.8 for Boot 2
  for (const p of chain) {
    const boot = /<parent>[\s\S]*?<artifactId>\s*spring-boot-starter-parent\s*<\/artifactId>[\s\S]*?<version>\s*(\d+)\./.exec(p.text);
    if (boot) return { major: Number(boot[1]) >= 3 ? 17 : 8, from: `${p.rel} (Spring Boot ${boot[1]} parent default)` };
  }
  return null;
}

const GRADLE_JDK: Array<[RegExp, string]> = [
  [/JavaLanguageVersion\.of\(\s*["']?(\d+)/, 'toolchain'],
  [/jvmToolchain\(\s*(\d+)/, 'jvmToolchain'],
  [/\brelease(?:\.set\(\s*|\s*=\s*)["']?(\d+)/, 'release'],
  [/sourceCompatibility\s*=\s*(?:JavaVersion\.VERSION_)?["']?([\d_.]+)/, 'sourceCompatibility'],
  [/targetCompatibility\s*=\s*(?:JavaVersion\.VERSION_)?["']?([\d_.]+)/, 'targetCompatibility'],
  [/JavaVersion\.VERSION_([\d_]+)/, 'JavaVersion'],
];

function gradleJdk(r: RepoReader, module: string, root: string): { major: number; from: string } | null {
  const candidates = [
    ...GRADLE_BUILD.map((b) => join(module, b)),
    ...(root !== module ? GRADLE_BUILD.map((b) => join(root, b)) : []),
    // convention plugins shared by the modules
    ...['buildSrc', 'build-logic', 'gradle/build-logic'].flatMap((d) => r.files(join(root, d)).filter((f) => /\.gradle(\.kts)?$/.test(f) && !/(^|\/)settings\.gradle/.test(f))),
  ];
  for (const rel of [...new Set(candidates)]) {
    const text = r.read(rel);
    if (text === null) continue;
    const code = text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [re, what] of GRADLE_JDK) {
      const m = re.exec(code);
      const n = m ? jdkMajor(m[1].replace(/_/g, '.')) : null;
      if (n) return { major: n, from: `${rel} (${what})` };
    }
  }
  return null;
}

/** Everything Verilizer needs to build and test the Java module in `dir`, or null when no pom.xml or build.gradle is above it. */
export function detectJavaToolchain(r: RepoReader, dir: string): JavaToolchain | null {
  const build = detectBuild(r, dir);
  if (!build) return null;
  const pins = readPins(r, build.module);
  let jdk: JavaToolchain['jdk'] | null = null;
  if (pins.java) {
    const n = jdkMajor(pins.java.value);
    if (n) jdk = { major: n, ...(jdkVendor(pins.java.value) ? { vendor: jdkVendor(pins.java.value) } : {}), from: pins.java.from };
  }
  jdk ??= (build.tool === 'maven' ? pomJdk(r, build.module, build.buildRoot) : gradleJdk(r, build.module, build.buildRoot))
    ?? { major: DEFAULT_JDK, from: 'Verilizer default (the repo names no JDK version)' };
  const toolVersion = wrapperVersion(r, build.buildRoot, build.tool) ?? pins[build.tool];
  return { ...build, jdk, ...(toolVersion ? { toolVersion } : {}) };
}

// ---------- Gradle and JDK compatibility ----------

/** Newest JDK a Gradle version can run on (docs.gradle.org compatibility matrix). */
export function maxJdkForGradle(version: string): number {
  const [maj, min] = version.split('.').map((x) => parseInt(x, 10) || 0);
  const v = maj * 100 + min;
  const table: Array<[number, number]> = [[901, 25], [814, 24], [810, 23], [808, 22], [805, 21], [803, 20], [706, 19], [705, 18], [703, 17], [700, 16], [607, 15], [603, 14], [600, 13], [500, 11]];
  for (const [from, jdk] of table) if (v >= from) return jdk;
  return 8;
}

/** JDK Gradle itself runs on: the project's, unless that Gradle is too old for it (then the toolchain compiles). */
export function gradleRunJdk(tc: JavaToolchain): number {
  if (tc.tool !== 'gradle') return tc.jdk.major;
  const version = tc.toolVersion?.value ?? defaultGradle(tc.jdk.major);
  const minimum = parseInt(version, 10) >= 9 ? 17 : 8;
  return Math.max(minimum, Math.min(tc.jdk.major, maxJdkForGradle(/\./.test(version) ? version : `${version}.99`)));
}

/** Wizualizer's own helper needs a JDK 17 or newer; older projects compile with --release / their toolchain on it. */
export const WIZ_MIN_JDK = 17;

// ---------- host tools through mise ----------

export interface HostTools {
  /** JDK the build (and wiz) runs on. */
  runJdk: string;
  /** Other JDKs a Gradle toolchain needs. */
  extraJdks: string[];
  /** mise tool specs to install and activate, e.g. ["java@temurin-21", "maven@3.9"]. */
  specs: string[];
}

const javaSpec = (major: number, vendor?: string) => `java@${vendor ?? 'temurin'}-${major}`;

/** What mise must provide on the host to record this module's tests with wiz. */
export function hostTools(tc: JavaToolchain, minJdk = WIZ_MIN_JDK): HostTools {
  const run = Math.max(tc.tool === 'gradle' ? gradleRunJdk(tc) : tc.jdk.major, minJdk);
  const runJdk = javaSpec(run, run === tc.jdk.major ? tc.jdk.vendor : undefined);
  const extraJdks = tc.tool === 'gradle' && tc.jdk.major !== run ? [javaSpec(tc.jdk.major, tc.jdk.vendor)] : [];
  const specs = [runJdk, ...extraJdks];
  // with a wrapper, the wrapper downloads its own Maven or Gradle
  if (!tc.wrapper) specs.push(tc.tool === 'maven' ? `maven@${tc.toolVersion?.value ?? DEFAULT_MAVEN}` : `gradle@${tc.toolVersion?.value ?? defaultGradle(tc.jdk.major)}`);
  return { runJdk, extraJdks, specs };
}

/** One line for logs and run results, e.g. "Maven 3.9.6 (wrapper) on JDK 17 (orders/pom.xml (java.version))". */
export function describeToolchain(tc: JavaToolchain): string {
  const tool = `${tc.tool === 'maven' ? 'Maven' : 'Gradle'} ${tc.toolVersion?.value ?? (tc.tool === 'maven' ? DEFAULT_MAVEN : defaultGradle(tc.jdk.major))}`;
  return `${tool}${tc.wrapper ? ' (wrapper)' : ''} on JDK ${tc.jdk.major}${tc.jdk.vendor ? ` ${tc.jdk.vendor}` : ''} (${tc.jdk.from})`
    + `${tc.buildRoot !== tc.module ? `, module ${tc.module} of the build in ${tc.buildRoot}` : ''}`;
}

// ---------- main class (services) ----------

/** The class a service starts from: set in the build file, else the @SpringBootApplication class, else the only main(). */
export function findMainClass(r: RepoReader, module: string): { value: string; from: string } | { problem: string } {
  for (const b of ['pom.xml', ...GRADLE_BUILD]) {
    const rel = join(module, b);
    const text = r.read(rel);
    if (text === null) continue;
    const m = /<(?:mainClass|start-class)>\s*([\w.$]+)\s*</.exec(stripXmlComments(text))
      ?? /\bmainClass(?:Name)?(?:\.set\(\s*|\s*=\s*)["']([\w.$]+)["']/.exec(text);
    if (m) return { value: m[1], from: rel };
  }
  const sources = r.files(join(module, 'src/main/java')).filter((f) => f.endsWith('.java'));
  const classOf = (rel: string, text: string) => {
    const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1];
    const name = rel.slice(rel.lastIndexOf('/') + 1, -'.java'.length);
    return pkg ? `${pkg}.${name}` : name;
  };
  const mains: Array<{ value: string; from: string }> = [];
  for (const rel of sources) {
    const text = r.read(rel) ?? '';
    if (/@SpringBootApplication\b/.test(text)) return { value: classOf(rel, text), from: rel };
    if (/\bstatic\s+void\s+main\s*\(\s*(final\s+)?String\s*(\[\]|\.\.\.)/.test(text) || /^\s*void\s+main\s*\(\s*\)/m.test(text)) mains.push({ value: classOf(rel, text), from: rel });
  }
  if (mains.length === 1) return mains[0];
  if (!mains.length) return { problem: `No main class in ${join(module, 'src/main/java')} (no @SpringBootApplication and no main method).` };
  return { problem: `${mains.length} classes in ${module} have a main method (${mains.map((m) => m.value).join(', ')}); name one with java: { main: ... } in verilizer.yaml.` };
}

// ---------- Dockerfile for a service Verilizer builds itself ----------

export interface JavaImages { build: string; run: string; command: string }

/** Docker images for the build and the runtime, and the build command (wrapper, or the tool the build image has). */
export function javaImages(tc: JavaToolchain): JavaImages {
  const jdk = gradleRunJdk(tc);
  const run = `eclipse-temurin:${tc.jdk.major}-jre`;
  if (tc.wrapper) return { build: `eclipse-temurin:${jdk}-jdk`, run, command: tc.tool === 'maven' ? 'sh ./mvnw' : 'sh ./gradlew' };
  if (tc.tool === 'maven') return { build: `maven:${tc.toolVersion?.value ?? DEFAULT_MAVEN}-eclipse-temurin-${jdk}`, run, command: 'mvn' };
  return { build: `gradle:${tc.toolVersion?.value ?? defaultGradle(tc.jdk.major)}-jdk${jdk}`, run, command: 'gradle' };
}

/** Gradle init script: a verilizerRuntime task in every Java project that gathers the main classes, resources and runtime jars. */
export const GRADLE_RUNTIME_INIT = `allprojects {
  plugins.withId('java') {
    tasks.register('verilizerRuntime', Sync) {
      def cp = sourceSets.main.runtimeClasspath
      dependsOn(cp)
      into(layout.buildDirectory.dir('verilizer-runtime'))
      from(cp.filter { it.isFile() && it.name.endsWith('.jar') }) { into 'lib' }
      from(cp.filter { it.isDirectory() }) { into 'classes' }
      duplicatesStrategy = DuplicatesStrategy.EXCLUDE
    }
  }
}
`;

export const CACHE_IDS = { maven: 'verilizer-java-m2', gradle: 'verilizer-java-gradle' } as const;
export const BUILD_SECRETS = { maven: 'verilizer-maven-settings', gradle: 'verilizer-gradle-properties' } as const;

/**
 * A two-stage Dockerfile for a Java service, built with the build root as context: compile with the repo's own
 * Maven or Gradle on the right JDK (dependencies in a BuildKit cache shared by every build, the developer's
 * settings.xml / gradle.properties as build secrets for private repositories), then run the main class on a JRE.
 */
export function javaDockerfile(tc: JavaToolchain, main: string, port?: number): string {
  const img = javaImages(tc);
  const mod = tc.module === tc.buildRoot ? '' : tc.buildRoot === '.' ? tc.module : tc.module.slice(tc.buildRoot.length + 1);
  const modDir = mod ? `${mod}/` : '';
  const lines = [
    '# Written by Verilizer for this env only (never into the repo). See docs/java.md.',
    `FROM ${img.build} AS build`,
    'WORKDIR /src',
    'COPY . .',
  ];
  if (tc.tool === 'maven') {
    lines.push(
      'ENV MAVEN_USER_HOME=/cache/m2 MAVEN_OPTS="-Xmx1g"',
      `RUN --mount=type=cache,id=${CACHE_IDS.maven},target=/cache/m2,sharing=locked \\`,
      `    --mount=type=secret,id=${BUILD_SECRETS.maven} \\`,
      `    S=""; if [ -f /run/secrets/${BUILD_SECRETS.maven} ]; then S="-s /run/secrets/${BUILD_SECRETS.maven}"; fi; \\`,
      `    ${img.command} -B -q --no-transfer-progress $S -Dmaven.repo.local=/cache/m2/repository -DskipTests ${mod ? `-pl ${mod} -am ` : ''}package \\`,
      '      org.apache.maven.plugins:maven-dependency-plugin:3.8.1:copy-dependencies -DincludeScope=runtime \\',
      ` && mkdir -p /out/lib && cp -r ${modDir}target/classes /out/classes && (cp -r ${modDir}target/dependency/. /out/lib/ 2>/dev/null || true)`,
    );
  } else {
    const task = `${tc.gradleProject && tc.gradleProject !== ':' ? tc.gradleProject : ''}:verilizerRuntime`;
    lines.push(
      'ENV GRADLE_USER_HOME=/cache/gradle GRADLE_OPTS="-Dorg.gradle.daemon=false -Xmx1g"',
      `COPY <<'EOF' /verilizer/init.gradle\n${GRADLE_RUNTIME_INIT}EOF`,
      `RUN --mount=type=cache,id=${CACHE_IDS.gradle},target=/cache/gradle \\`,
      `    --mount=type=secret,id=${BUILD_SECRETS.gradle} \\`,
      `    P=""; if [ -f /run/secrets/${BUILD_SECRETS.gradle} ]; then P=1; cp /run/secrets/${BUILD_SECRETS.gradle} /cache/gradle/gradle.properties; fi; \\`,
      `    ${img.command} --no-daemon -q --console=plain --no-scan -Dorg.gradle.jvmargs=-Xmx1g --init-script /verilizer/init.gradle ${task} -x test; RC=$?; \\`,
      '    if [ -n "$P" ]; then rm -f /cache/gradle/gradle.properties; fi; [ $RC -eq 0 ] \\',
      ` && mkdir -p /out && cp -r ${modDir}build/verilizer-runtime/. /out/ && mkdir -p /out/classes /out/lib`,
    );
  }
  lines.push(
    '',
    `FROM ${img.run}`,
    'WORKDIR /app',
    'COPY --from=build /out/ /app/',
    ...(port ? [`EXPOSE ${port}`] : []),
    `ENTRYPOINT ["java", "-cp", "/app/classes:/app/lib/*", "${main}"]`,
    '',
  );
  return lines.join('\n');
}
