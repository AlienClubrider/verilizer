import { basename, resolve } from "node:path";
import { existsSync, statSync } from "node:fs";
import { envRefs, readServiceConfig } from "./config.js";
import { scanEntryPoints } from "./entrypoints.js";
import { isInside, readRepo, type RepoFile } from "./files.js";
import { scanOutbound } from "./outbound.js";
import { scanResources } from "./resources.js";
import { findServices } from "./services.js";
import type { Analysis, ResourceKind } from "./types.js";

const IMAGE_KIND: Array<[RegExp, ResourceKind]> = [
  [/postgres|postgis/, "postgres"], [/mysql|mariadb/, "mysql"], [/redis|valkey/, "redis"], [/kafka|redpanda/, "kafka"],
];

/** Reads a repo from disk and returns what it runs, uses and listens on. Local only: no network, no LLM. */
export function analyzeRepo(rootArg: string, opts: { maxFiles?: number } = {}): Analysis {
  const started = Date.now();
  const root = resolve(rootArg);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`The folder ${root} does not exist.`);
  const repo = readRepo(root, opts.maxFiles ?? 5000);
  const scan = findServices(repo, basename(root));
  const unknowns = [...scan.unknowns];
  const services = scan.services;
  const names = services.map((s) => s.name);

  // Each file belongs to the deepest service folder that contains it.
  const owner = (rel: string) => services.filter((s) => isInside(rel, s.path)).sort((a, b) => b.path.length - a.path.length)[0];
  const filesOf = new Map<string, RepoFile[]>(services.map((s) => [s.name, []]));
  for (const f of repo.files) {
    const s = owner(f.rel);
    if (s) filesOf.get(s.name)!.push(f);
  }

  const analysis: Analysis = {
    schemaVersion: 1, root, services, resources: [], entrypoints: [], outboundCalls: [], envVars: [],
    composeFiles: scan.composeFiles, unknowns, stats: { filesScanned: repo.files.length, ms: 0, truncated: repo.truncated },
  };
  for (const s of services) {
    const files = filesOf.get(s.name)!;
    const config = readServiceConfig(files);
    analysis.resources.push(...scanResources({ service: s.name, files, config }, unknowns));
    analysis.entrypoints.push(...scanEntryPoints({ service: s.name, dir: s.path, files, config }, unknowns));
    analysis.outboundCalls.push(...scanOutbound(s.name, files, config, names, unknowns));
    const seen = new Set<string>();
    for (const f of files) {
      if (/(^|\/)(package-lock\.json|yarn\.lock)$/.test(f.rel)) continue;
      f.lines.forEach((l, i) => {
        for (const v of envRefs(l)) if (!seen.has(v)) { seen.add(v); analysis.envVars.push({ service: s.name, name: v, file: f.rel, line: i + 1 }); }
      });
    }
  }
  // Compose image services (postgres:16, redis:7...) are evidence for the services that depend on them.
  for (const img of scan.composeImages) {
    const kind = IMAGE_KIND.find(([re]) => re.test(img.image))?.[1];
    if (!kind) continue;
    for (const dep of img.dependents) {
      const svc = services.find((s) => s.path === dep || s.name === dep)?.name;
      if (!svc) continue;
      let use = analysis.resources.find((u) => u.service === svc && u.kind === kind);
      if (!use) { use = { kind, service: svc, envVars: [], configKeys: [], evidence: [] }; analysis.resources.push(use); }
      use.evidence.push({ file: img.file, line: img.line, text: img.text });
    }
  }
  // A listener in a script with its own main block will not run unless something starts that script.
  for (const e of analysis.entrypoints) {
    if (e.kind === "http") continue;
    const f = repo.byRel.get(e.file);
    const s = services.find((x) => x.name === e.service);
    if (!f || !s || !f.lines.some((l) => /^if __name__ == ["']__main__["']|^\s*public static void main\(|require\.main === module/.test(l))) continue;
    const short = e.file.slice(s.path === "." ? 0 : s.path.length + 1);
    if (s.build.startCommand?.includes(short) || s.build.startCommand?.includes(short.replace(/\.py$/, "").replace(/\//g, "."))) continue;
    if (/\.(java|kt)$/.test(e.file)) continue; // Spring listeners run inside the app
    unknowns.push({
      service: s.name, what: "second process", file: e.file, line: e.line,
      why: `The ${e.kind} listener lives in ${short}, which has its own main block and is not started by the service's start command (${s.build.startCommand ?? "none found"}). It may need its own service entry with that command.`,
    });
  }
  for (const s of services) {
    const http =analysis.entrypoints.filter((e) => e.service === s.name && e.kind === "http").length;
    if (s.framework && ["spring-boot", "express", "fastify", "koa", "fastapi", "flask", "nestjs"].includes(s.framework) && http === 0) {
      unknowns.push({ service: s.name, what: "http routes", why: `It uses ${s.framework} but no route definitions were recognised; they may be built dynamically.` });
    }
    if (s.framework === "nestjs" || s.framework === "django") {
      unknowns.push({ service: s.name, what: "http routes", why: `${s.framework} routes are not read yet; list them by hand.` });
    }
  }
  if (repo.truncated) unknowns.push({ what: "coverage", why: `Only the first ${opts.maxFiles ?? 5000} files were read.` });
  analysis.stats.ms = Date.now() - started;
  return analysis;
}
