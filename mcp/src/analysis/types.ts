// The documented shape analyze_repo returns (see mcp/README.md). Shared later by the Wizualizer step,
// so change it only by adding optional fields.

/** Where a finding came from: a repo-relative file and 1-based line. */
export interface Source {
  file: string;
  line: number;
}

export type Language = "java" | "node" | "python" | "go" | "unknown";
export type ResourceKind = "postgres" | "mysql" | "sqs" | "sns" | "s3" | "redis" | "kafka";

export interface Finding extends Source {
  /** The trimmed source line, max 160 chars, so an agent can check without opening the file. */
  text: string;
}

export interface BuildInfo {
  /** How the repo already builds this service: its own Dockerfile, a compose entry, a Procfile line, or none. */
  container: "dockerfile" | "compose" | "none";
  dockerfile?: string;
  compose?: Finding & { service: string };
  procfile?: Finding;
  buildTool?: "maven" | "gradle" | "npm" | "yarn" | "pnpm" | "pip" | "poetry" | "uv" | "go";
  /** Command that builds the service, when one is needed. */
  buildCommand?: string;
  /** Command that starts it, plus where that came from. */
  startCommand?: string;
  startFrom?: Finding | { file: string; line: 0; text: string };
  port?: { value: number } & (Finding | { file: ""; line: 0; text: string });
  runtimeVersion?: Finding & { value: string };
  /** Java only: what Verilizer needs to build it itself with `java: {}` in verilizer.yaml. */
  java?: JavaBuild;
}

export interface JavaBuild {
  /** Folder the build runs in: the top pom.xml that lists the module, or the folder with settings.gradle(.kts). */
  buildRoot: string;
  /** mvnw / gradlew in the build root. */
  wrapper: boolean;
  /** Maven or Gradle version from the wrapper or a pin file (.tool-versions, mise.toml, .sdkmanrc). */
  toolVersion?: Finding & { value: string };
  /** Class the service starts from (build file mainClass, @SpringBootApplication, or the only main method). */
  main?: Finding & { value: string };
  /** Why no single main class was found (then give java: { main: ... }). */
  mainProblem?: string;
  /** The repo's Dockerfile copies a jar built beforehand (target/ or build/libs/), so it cannot build a clean checkout. */
  dockerfileNeedsJar?: boolean;
}

export interface Service {
  name: string;
  /** Folder relative to the repo root ("." for the root). */
  path: string;
  language: Language;
  framework?: string;
  manifest: string;
  build: BuildInfo;
}

export interface ResourceUse {
  kind: ResourceKind;
  /** Best guess at the resource's name (queue/topic/bucket/db), when the code shows one. */
  name?: string;
  service: string;
  /** Env vars that point at it (DB_URL, ORDERS_QUEUE_URL...). */
  envVars: string[];
  /** Config keys that point at it (spring.datasource.url...). */
  configKeys: string[];
  evidence: Finding[];
}

export interface EntryPoint {
  kind: "http" | "sqs" | "sns" | "kafka" | "schedule" | "s3";
  service: string;
  method?: string;
  path?: string;
  queue?: string;
  topic?: string;
  schedule?: string;
  /** Function or method that handles it. */
  handler?: string;
  file: string;
  line: number;
  text: string;
  /** Set when part of it could not be worked out statically. */
  unsure?: string;
}

export interface OutboundCall extends Finding {
  service: string;
  client: string;
  method?: string;
  /** Literal URL or the env var / config key the base URL comes from. */
  target?: string;
  envVar?: string;
  configKey?: string;
  /** Another service in this repo, when the target names one. Otherwise the call leaves the repo. */
  toService?: string;
}

export interface Unknown {
  service?: string;
  what: string;
  why: string;
  file?: string;
  line?: number;
}

export interface Analysis {
  schemaVersion: 1;
  root: string;
  services: Service[];
  resources: ResourceUse[];
  entrypoints: EntryPoint[];
  outboundCalls: OutboundCall[];
  /** Env vars each service reads, with first place seen. */
  envVars: Array<{ service: string; name: string; file: string; line: number }>;
  composeFiles: string[];
  unknowns: Unknown[];
  stats: { filesScanned: number; ms: number; truncated: boolean };
}
