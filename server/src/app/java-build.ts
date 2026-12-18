// How a `java:` service in verilizer.yaml is built: the repo's own Maven or Gradle on the JDK it asks for, in Docker.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { folderReader } from '../adapters/repo-files.js';
import type { JavaServiceConfig } from '../domain/config.js';
import { BUILD_SECRETS, describeToolchain, detectJavaToolchain, findMainClass, javaDockerfile } from '../domain/java-toolchain.js';

export interface JavaBuildPlan { buildRoot: string; dockerfile: string; text: string }

/** The Dockerfile (and the folder to build in) for the Java module at `modulePath` of a checkout. */
export function javaBuildPlan(checkout: string, modulePath: string, cfg: JavaServiceConfig, port?: number): JavaBuildPlan | { problem: string } {
  const files = folderReader(checkout);
  const tc = detectJavaToolchain(files, modulePath);
  if (!tc) return { problem: `There is no pom.xml or build.gradle(.kts) in ${modulePath} or above it.` };
  if (cfg.jdk) tc.jdk = { major: cfg.jdk, from: 'verilizer.yaml' };
  const main = cfg.main ? { value: cfg.main, from: 'verilizer.yaml' } : findMainClass(files, tc.module);
  if ('problem' in main) return { problem: main.problem };
  return { buildRoot: tc.buildRoot, dockerfile: javaDockerfile(tc, main.value, port), text: `${describeToolchain(tc)}, main ${main.value}` };
}

/** The developer's own Maven settings and Gradle properties (private repositories, mirrors), as build secrets when present. */
export function javaBuildSecrets(home = os.homedir(), env = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  const m2 = path.join(home, '.m2', 'settings.xml');
  const gradle = path.join(env.GRADLE_USER_HOME || path.join(home, '.gradle'), 'gradle.properties');
  if (fs.existsSync(m2)) out[BUILD_SECRETS.maven] = m2;
  if (fs.existsSync(gradle)) out[BUILD_SECRETS.gradle] = gradle;
  return out;
}
