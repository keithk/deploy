// ABOUTME: Docker-compose project management for sites of type='compose'.
// ABOUTME: Generates an override file (port mapping, /data mount, env_file) and runs `docker compose` operations.

import { $ } from "bun";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { info, debug, error } from "@keithk/deploy-core";
import type { Site } from "@keithk/deploy-core";
import { assertSafeCompose } from "../api/compose";
import { ensureDataDirectory, getSiteDataPath } from "./container";

const SITES_BASE_PATH = process.env.ROOT_DIR || "/var/deploy/sites";

const COMPOSE_FILENAME = "docker-compose.yml";

/**
 * Env file written beside the compose file with the same variables the primary
 * service receives, so other services can opt in with `env_file: [deploy.env]`.
 */
export const DEPLOY_ENV_FILENAME = "deploy.env";

/**
 * Minimal environment passed to `docker compose` invocations so host secrets
 * (such as DEPLOY_ENCRYPTION_KEY, GITHUB_TOKEN, ADMIN_PASSWORD) are never
 * exposed to `${VAR}` interpolation inside user-supplied compose YAML.
 */
function getSanitizedComposeEnv(): Record<string, string> {
  const allowedKeys = [
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH",
  ];
  const env: Record<string, string> = {};
  for (const key of allowedKeys) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return env;
}

/**
 * Escape `$` as `$$` so docker compose passes literal dollar signs (e.g. bcrypt
 * hashes or secrets) into container env vars instead of interpolating them.
 */
function escapeComposeDollars(vars: Record<string, string>): Record<string, string> {
  const escaped: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    escaped[k] = v.replace(/\$/g, "$$$$");
  }
  return escaped;
}

/**
 * The compose project name for a site. Used as `docker compose -p <name>`.
 * Must stay in sync between create, deploy, sleep/wake and delete paths.
 */
export function composeProjectName(siteName: string): string {
  return `deploy-${siteName}`;
}

/**
 * Working directory for the compose project on disk.
 */
export function composeProjectDir(siteName: string): string {
  return join(SITES_BASE_PATH, siteName);
}

/**
 * The `-f` arguments passed to every `docker compose` invocation for a site.
 */
export function composeFilesArgs(siteName: string): string[] {
  return ["-f", join(composeProjectDir(siteName), COMPOSE_FILENAME)];
}

interface ComposeServiceMap {
  [name: string]: Record<string, unknown>;
}

interface PrepareOptions {
  primaryService: string;
  primaryPort: number;
  allocatedPort: number;
  persistentStorage: boolean;
  envVars: Record<string, string>;
  siteName: string;
}

/**
 * Normalize compose's `environment:` field — accepts both list form (`KEY=VALUE`)
 * and map form, returns a map.
 */
function normalizeEnvironment(env: unknown): Record<string, string> {
  if (!env) return {};
  if (Array.isArray(env)) {
    const map: Record<string, string> = {};
    for (const entry of env) {
      if (typeof entry !== "string") continue;
      const eq = entry.indexOf("=");
      if (eq === -1) {
        map[entry] = "";
      } else {
        map[entry.slice(0, eq)] = entry.slice(eq + 1);
      }
    }
    return map;
  }
  if (typeof env === "object") {
    const map: Record<string, string> = {};
    for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
      map[k] = v == null ? "" : String(v);
    }
    return map;
  }
  return {};
}

/**
 * The variables the platform hands a compose site: the site's env vars plus
 * DATA_DIR when persistent storage is on.
 */
export function platformEnvVars(
  envVars: Record<string, string>,
  persistentStorage: boolean
): Record<string, string> {
  const vars = { ...envVars };
  if (persistentStorage && vars.DATA_DIR === undefined) {
    vars.DATA_DIR = "/data";
  }
  return vars;
}

/**
 * Render env vars in the KEY=VALUE form docker compose's `env_file` reads.
 * Values are double-quoted with backslash, quote, and newline escaped, which
 * compose unescapes, so multi-line secrets survive the round trip.
 */
export function renderEnvFile(envVars: Record<string, string>): string {
  const lines = Object.entries(envVars).map(([key, value]) => {
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
    return `${key}="${escaped}"`;
  });
  return `${lines.join("\n")}\n`;
}

/**
 * Take the user's compose YAML and return a deploy-ready version that:
 *   - strips `ports:` from every service (we won't let any service publish on the host)
 *   - on the primary service: adds a single `127.0.0.1:<allocatedPort>:<primaryPort>` binding
 *   - on the primary service: merges our env vars into `environment:` (ours win on conflicts)
 *   - on the primary service: appends `/var/deploy/data/<name>:/data` to `volumes:` when
 *     persistent storage is enabled
 *
 * We rewrite the file in place rather than emit a docker-compose.override.yml because
 * compose's merge semantics for `ports:` is *append*, and `environment:` always overrides
 * `env_file:` — both make override-based isolation hard to get right. Rewriting is
 * simpler and predictable. The user's original YAML is preserved verbatim in the DB
 * (`sites.compose_yaml`); the on-disk file is a generated deploy artifact.
 */
export function prepareDeployCompose(
  composeYaml: string,
  options: PrepareOptions
): string {
  const parsed = parseYaml(composeYaml);
  assertSafeCompose(parsed);

  const root = parsed as { services: ComposeServiceMap };
  const services = root.services;
  const { primaryService, primaryPort, allocatedPort, persistentStorage, envVars, siteName } = options;

  if (!services[primaryService]) {
    throw new Error(
      `Primary service \`${primaryService}\` is not present in the compose file`
    );
  }

  // 1. Strip ports from every service — no service may publish on the host.
  for (const name of Object.keys(services)) {
    const svc = services[name];
    if (svc && typeof svc === "object" && "ports" in svc) {
      delete svc.ports;
    }
  }

  // 2. Primary service: add our single host binding.
  const primary = services[primaryService];
  primary.ports = [`127.0.0.1:${allocatedPort}:${primaryPort}`];

  // 3. Primary service: merge env vars (ours win; escape `$` so compose doesn't interpolate).
  const merged = {
    ...normalizeEnvironment(primary.environment),
    ...escapeComposeDollars(platformEnvVars(envVars, persistentStorage)),
  };
  primary.environment = merged;

  // 4. Primary service: append /data mount when persistent storage is on.
  if (persistentStorage) {
    const existingVolumes = Array.isArray(primary.volumes)
      ? [...(primary.volumes as unknown[])]
      : [];
    existingVolumes.push(`${getSiteDataPath(siteName)}:/data`);
    primary.volumes = existingVolumes;
  }

  return stringifyYaml(root);
}

interface WriteOptions {
  allocatedPort: number;
  envVars: Record<string, string>;
  persistentStorage: boolean;
}

/**
 * Write the deploy-ready docker-compose.yml to disk.
 * Creates the directory if missing. Overwrites existing files.
 */
export function writeComposeProject(site: Site, options: WriteOptions): void {
  if (!site.compose_yaml || !site.primary_service || site.primary_port == null) {
    throw new Error(
      `Site ${site.name} is type='compose' but missing compose_yaml/primary_service/primary_port`
    );
  }

  const dir = composeProjectDir(site.name);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    info(`Created compose project dir: ${dir}`);
  }

  if (options.persistentStorage) {
    ensureDataDirectory(site.name);
  }

  const composeYaml = prepareDeployCompose(site.compose_yaml, {
    primaryService: site.primary_service,
    primaryPort: site.primary_port,
    allocatedPort: options.allocatedPort,
    persistentStorage: options.persistentStorage,
    envVars: options.envVars,
    siteName: site.name,
  });

  writeFileSync(join(dir, COMPOSE_FILENAME), composeYaml, { mode: 0o600 });
  writeFileSync(
    join(dir, DEPLOY_ENV_FILENAME),
    renderEnvFile(platformEnvVars(options.envVars, options.persistentStorage)),
    { mode: 0o600 }
  );
  debug(`Wrote compose project files for ${site.name}`);
}

/**
 * Remove the on-disk compose project directory.
 */
export function removeComposeProjectDir(siteName: string): void {
  const dir = composeProjectDir(siteName);
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
    info(`Removed compose project dir: ${dir}`);
  }
}

export async function pullCompose(siteName: string): Promise<void> {
  const project = composeProjectName(siteName);
  const args = composeFilesArgs(siteName);
  info(`Pulling images for compose project ${project}`);
  await $`docker compose -p ${project} ${args} pull`.env(getSanitizedComposeEnv()).quiet();
}

export async function upCompose(siteName: string): Promise<void> {
  const project = composeProjectName(siteName);
  const args = composeFilesArgs(siteName);
  info(`Bringing up compose project ${project}`);
  await $`docker compose -p ${project} ${args} up -d --remove-orphans`
    .env(getSanitizedComposeEnv())
    .quiet();
}

/**
 * Stop containers without removing them. Used by sleep-monitor so wake is fast.
 */
export async function stopCompose(siteName: string): Promise<void> {
  const project = composeProjectName(siteName);
  const args = composeFilesArgs(siteName);
  info(`Stopping compose project ${project}`);
  const result = await $`docker compose -p ${project} ${args} stop`
    .env(getSanitizedComposeEnv())
    .nothrow()
    .quiet();
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim();
    if (/no such|not running|no containers/i.test(stderr)) {
      debug(`docker compose stop for ${project} already stopped: ${stderr}`);
      return;
    }
    throw new Error(`docker compose stop failed for ${project}: ${stderr}`);
  }
}

/**
 * Resume previously-stopped containers. Used by wake.
 */
export async function startCompose(siteName: string): Promise<void> {
  const project = composeProjectName(siteName);
  const args = composeFilesArgs(siteName);
  info(`Starting compose project ${project}`);
  await $`docker compose -p ${project} ${args} start`.env(getSanitizedComposeEnv()).quiet();
}

/**
 * Tear down compose project (stop + remove containers, optionally volumes).
 */
export async function downCompose(
  siteName: string,
  removeVolumes = false
): Promise<void> {
  const project = composeProjectName(siteName);
  const args = composeFilesArgs(siteName);
  const dir = composeProjectDir(siteName);
  if (!existsSync(join(dir, COMPOSE_FILENAME))) {
    debug(`No compose file on disk for ${project}; skipping down`);
    return;
  }
  info(`Bringing down compose project ${project}${removeVolumes ? " (with volumes)" : ""}`);
  try {
    if (removeVolumes) {
      await $`docker compose -p ${project} ${args} down -v --remove-orphans`
        .env(getSanitizedComposeEnv())
        .quiet();
    } else {
      await $`docker compose -p ${project} ${args} down --remove-orphans`
        .env(getSanitizedComposeEnv())
        .quiet();
    }
  } catch (err) {
    error(`docker compose down failed for ${project}: ${err}`);
  }
}

/**
 * Resolve the docker container ID of the primary service in a running compose project.
 * Returns null if compose is not running.
 */
export async function getPrimaryContainerId(
  siteName: string,
  primaryService: string
): Promise<string | null> {
  const project = composeProjectName(siteName);
  const args = composeFilesArgs(siteName);
  try {
    const out = await $`docker compose -p ${project} ${args} ps -q ${primaryService}`
      .env(getSanitizedComposeEnv())
      .text();
    const id = out.trim();
    return id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * The docker container *name* of the primary service. Convenient for stable references
 * that survive the project rename. Falls back to the project-prefixed default if compose
 * is not running.
 */
export async function getPrimaryContainerName(
  siteName: string,
  primaryService: string
): Promise<string> {
  const id = await getPrimaryContainerId(siteName, primaryService);
  if (!id) {
    return `${composeProjectName(siteName)}-${primaryService}-1`;
  }
  try {
    const name = await $`docker inspect -f '{{.Name}}' ${id}`.text();
    return name.trim().replace(/^\//, "");
  } catch {
    return `${composeProjectName(siteName)}-${primaryService}-1`;
  }
}

export async function getComposeLogs(
  siteName: string,
  lines: number = 100
): Promise<string> {
  const project = composeProjectName(siteName);
  const args = composeFilesArgs(siteName);
  try {
    return await $`docker compose -p ${project} ${args} logs --tail ${lines} 2>&1`
      .env(getSanitizedComposeEnv())
      .text();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    error(`Failed to get compose logs for ${project}: ${message}`);
    throw new Error(`Failed to get compose logs: ${message}`);
  }
}
