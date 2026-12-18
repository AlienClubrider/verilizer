import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseDocument, stringify } from "yaml";
import { validateConfig, validateConfigText, validateScenario, type ValidationResult } from "./validate.js";

// Everything the tool adds to a user's repo goes through here: verify.yaml plus files under .verify/ that it points to.

export const CONFIG_FILE = "verify.yaml";
const SECRET_VALUE = /AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}|\bsk_(live|test)_[A-Za-z0-9]{10,}|\bxox[abpr]-[A-Za-z0-9-]{10,}/;
const SECRET_ASSIGN = /^\s*(?:ENV\s+|ARG\s+)?[A-Z_]*(PASSWORD|SECRET|TOKEN|API_?KEY)[A-Z_]*\s*[= ]\s*["']?(?!\$)[^\s"'$]{4,}/m;

type Obj = Record<string, unknown>;

export interface ExtraFile { path: string; content: string }
export interface WriteResult extends ValidationResult { written: string[] }

function repoRoot(repo: string): string {
  const root = resolve(repo);
  if (!existsSync(root)) throw new Error(`The repo folder ${root} does not exist.`);
  return root;
}

/** Writes verify.yaml and the .verify/ files it references. Refuses anything else. */
export function writeConfig(repo: string, config: Obj | string, files: ExtraFile[] = [], overwrite = false): WriteResult {
  const root = repoRoot(repo);
  const cfg: Obj = typeof config === "string" ? (parseDocument(config).toJS() as Obj) : config;
  const errors: string[] = [];
  if (existsSync(join(root, CONFIG_FILE)) && !overwrite) {
    errors.push(`${CONFIG_FILE} already exists. Pass overwrite: true to replace it (saved presets in it would be lost unless you include them).`);
  }
  const referenced = new Set<string>();
  const services = (cfg.services && typeof cfg.services === "object" ? cfg.services : {}) as Record<string, Obj>;
  for (const s of Object.values(services)) if (typeof s?.build === "string") referenced.add(s.build);
  for (const r of Object.values((cfg.resources ?? {}) as Record<string, Obj>)) if (typeof r?.seed === "string") referenced.add(r.seed);
  const scenariosDir = typeof cfg.scenarios === "string" ? cfg.scenarios.replace(/\/+$/, "") : undefined;

  const pending = new Set<string>();
  for (const f of files) {
    const p = f.path.replace(/^\.\//, "");
    if (!p.startsWith(".verify/") || p.split("/").includes("..")) { errors.push(`File "${f.path}" is outside .verify/. Only verify.yaml and files under .verify/ may be written.`); continue; }
    const isScenario = scenariosDir && p.startsWith(scenariosDir + "/");
    if (!referenced.has(p) && !isScenario) { errors.push(`File "${p}" is not referenced by verify.yaml (as a service build, a resource seed, or under the scenarios folder), so it would be clutter.`); continue; }
    if (/dockerfile/i.test(p)) {
      const owner = Object.entries(services).find(([, s]) => s?.build === p);
      const own = owner && typeof owner[1].path === "string" ? ["Dockerfile", `${owner[0]}.Dockerfile`].map((n) => join(root, owner[1].path as string, n)).find(existsSync) : undefined;
      if (own) errors.push(`Service "${owner![0]}" already has its own Dockerfile (${own.slice(root.length + 1)}). Point at it with dockerfile: instead of writing a new one.`);
    }
    if (SECRET_VALUE.test(f.content) || SECRET_ASSIGN.test(f.content)) errors.push(`File "${p}" seems to contain a secret. Pass secrets at run time via \${secret.NAME} in env instead.`);
    pending.add(p);
  }
  const v = validateConfig(cfg, root, (p) => pending.has(p.replace(/^\.\//, "")) || existsSync(join(root, p)));
  errors.push(...v.errors);
  if (scenariosDir) {
    for (const f of files.filter((x) => x.path.replace(/^\.\//, "").startsWith(scenariosDir + "/"))) {
      errors.push(...validateScenario(parseDocument(f.content).toJS(), cfg).map((e) => `${f.path}: ${e}`));
    }
  }
  if (errors.length) return { ok: false, errors, warnings: v.warnings, written: [] };

  const written: string[] = [];
  writeFileSync(join(root, CONFIG_FILE), typeof config === "string" ? config : stringify(cfg, { lineWidth: 0 }));
  written.push(CONFIG_FILE);
  for (const f of files) {
    const p = f.path.replace(/^\.\//, "");
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), f.content.endsWith("\n") ? f.content : f.content + "\n");
    written.push(p);
  }
  return { ok: true, errors: [], warnings: v.warnings, written };
}

export function readConfigText(repo: string): string {
  const p = join(repoRoot(repo), CONFIG_FILE);
  if (!existsSync(p)) throw new Error(`There is no ${CONFIG_FILE} in ${resolve(repo)} yet. Run analyze_repo, then write_config.`);
  return readFileSync(p, "utf8");
}

export function validateRepoConfig(repo: string, yamlText?: string): ValidationResult {
  const root = repoRoot(repo);
  const text = yamlText ?? readConfigText(root);
  const result = validateConfigText(text, root);
  // Saved scenarios are part of the config too.
  const cfg = parseDocument(text).toJS() as Obj | null;
  if (cfg && typeof cfg.scenarios === "string" && existsSync(join(root, cfg.scenarios))) {
    for (const n of readdirSync(join(root, cfg.scenarios)).filter((x) => /\.ya?ml$/.test(x))) {
      const doc = parseDocument(readFileSync(join(root, cfg.scenarios, n), "utf8"));
      const errs = doc.errors.length ? [`not valid YAML: ${doc.errors[0].message.split("\n")[0]}`] : validateScenario(doc.toJS(), cfg);
      result.errors.push(...errs.map((e) => `${cfg.scenarios}/${n}: ${e}`));
    }
    result.ok = result.errors.length === 0;
  }
  return result;
}

export interface Preset { name: string; headers?: Record<string, string>; body?: unknown }

/** Adds or replaces a preset (by name) on an entry point in verify.yaml, keeping comments and layout. */
export function savePreset(repo: string, entrypoint: string, preset: Preset): WriteResult {
  const root = repoRoot(repo);
  const doc = parseDocument(readConfigText(root));
  const eps = doc.get("entrypoints") as { items?: Array<{ get(k: string): unknown; set(k: string, v: unknown): void }> } | undefined;
  const ep = eps?.items?.find((e) => e.get("id") === entrypoint);
  if (!ep) return { ok: false, errors: [`Entry point "${entrypoint}" is not in verify.yaml. Add it with write_config first.`], warnings: [], written: [] };
  const current = ((doc.toJS() as Obj).entrypoints as Obj[]).find((e) => e.id === entrypoint)!;
  const presets = (Array.isArray(current.presets) ? current.presets : []) as Preset[];
  const clean: Preset = { name: preset.name, headers: preset.headers ?? {}, body: preset.body ?? null };
  const i = presets.findIndex((p) => p.name === preset.name);
  if (i >= 0) presets[i] = clean; else presets.push(clean);
  ep.set("presets", doc.createNode(presets));
  const text = doc.toString({ lineWidth: 0 });
  const v = validateConfigText(text, root);
  if (!v.ok) return { ...v, written: [] };
  writeFileSync(join(root, CONFIG_FILE), text);
  return { ...v, written: [CONFIG_FILE] };
}

export interface Scenario { name: string; steps: Array<{ entrypoint: string; preset?: string; body?: unknown; expect?: Obj }> }

/** Writes .verify/scenarios/<name>.yaml (adding `scenarios:` to verify.yaml if it is missing). */
export function saveScenario(repo: string, scenario: Scenario): WriteResult {
  const root = repoRoot(repo);
  const doc = parseDocument(readConfigText(root));
  const cfg = doc.toJS() as Obj;
  const errors = validateScenario(scenario, cfg);
  if (errors.length) return { ok: false, errors, warnings: [], written: [] };
  const written: string[] = [];
  let dir = typeof cfg.scenarios === "string" ? cfg.scenarios.replace(/\/+$/, "") : undefined;
  if (!dir) {
    dir = ".verify/scenarios";
    doc.set("scenarios", dir);
    writeFileSync(join(root, CONFIG_FILE), doc.toString({ lineWidth: 0 }));
    written.push(CONFIG_FILE);
  }
  const rel = `${dir}/${scenario.name}.yaml`;
  mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, rel), stringify(scenario, { lineWidth: 0 }));
  written.push(rel);
  return { ok: true, errors: [], warnings: [], written };
}
