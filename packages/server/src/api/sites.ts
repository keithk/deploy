// ABOUTME: REST API endpoints for site management.
// ABOUTME: Handles CRUD operations, deployments, share links, environment variables, and build sources.

import {
  siteModel,
  shareLinkModel,
  logModel,
  containerMetricModel,
  settingsModel,
  parseBuildSources,
  isValidHostname,
  error,
  info,
} from "@keithk/deploy-core";
import { requireAuth } from "../middleware/auth";
import { deploySite, cancelActiveSiteDeployments } from "../services/deploy";
import { wakeSite } from "../services/wake";
import { attachDatabase, detachDatabase } from "../services/database";
import {
  analyticsDashboardUrl,
  disableAnalytics,
  enableAnalytics,
} from "../services/analytics";
import { teardownSite, getSiteLogs } from "../services/site-ops";
import { validateBuildSources } from "../services/overlay";
import { parseComposeFile, ComposeError } from "./compose";
import type { BuildSource } from "@keithk/deploy-core";

const SITE_NAME_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidSiteName(name: string): boolean {
  return SITE_NAME_REGEX.test(name);
}

/**
 * Handle all /api/sites/* requests
 * Returns Response if handled, null if not a sites path
 */
export async function handleSitesApi(
  request: Request,
  path: string
): Promise<Response | null> {
  // Only handle /api/sites paths
  if (!path.startsWith("/api/sites")) {
    return null;
  }

  // All sites endpoints require authentication
  const authResponse = requireAuth(request);
  if (authResponse) {
    return authResponse;
  }

  const method = request.method;
  const pathParts = path.split("/").filter(Boolean); // ['api', 'sites', ...]

  // GET /api/sites - List all sites
  if (method === "GET" && pathParts.length === 2) {
    return handleListSites();
  }

  // POST /api/sites - Create new site
  if (method === "POST" && pathParts.length === 2) {
    return handleCreateSite(request);
  }

  // Extract site ID for single-site operations
  const siteId = pathParts[2];
  if (!siteId) {
    return null;
  }

  // GET /api/sites/:id - Get single site
  if (method === "GET" && pathParts.length === 3) {
    return handleGetSite(siteId);
  }

  // PATCH /api/sites/:id - Update site
  if (method === "PATCH" && pathParts.length === 3) {
    return handleUpdateSite(siteId, request);
  }

  // DELETE /api/sites/:id - Delete site
  if (method === "DELETE" && pathParts.length === 3) {
    return handleDeleteSite(siteId);
  }

  // Check for sub-resource operations
  const subResource = pathParts[3];

  // POST /api/sites/:id/deploy - Trigger deployment
  if (method === "POST" && subResource === "deploy") {
    return handleDeploySite(siteId);
  }

  // POST /api/sites/:id/wake - Wake a sleeping site
  if (method === "POST" && subResource === "wake") {
    return handleWakeSite(siteId);
  }

  // GET /api/sites/:id/logs - Get site logs
  if (method === "GET" && subResource === "logs") {
    return handleGetLogs(siteId, request);
  }

  // POST /api/sites/:id/share - Create share link
  if (method === "POST" && subResource === "share") {
    return handleCreateShareLink(siteId, request);
  }

  // GET /api/sites/:id/env - Get environment variables
  if (method === "GET" && subResource === "env") {
    return handleGetEnvVars(siteId);
  }

  // PATCH /api/sites/:id/env - Update environment variables
  if (method === "PATCH" && subResource === "env") {
    return handleUpdateEnvVars(siteId, request);
  }

  // GET /api/sites/:id/build-sources - Get build sources
  if (method === "GET" && subResource === "build-sources") {
    return handleGetBuildSources(siteId);
  }

  // PUT /api/sites/:id/build-sources - Replace build sources
  if (method === "PUT" && subResource === "build-sources") {
    return handleSetBuildSources(siteId, request);
  }

  // POST /api/sites/:id/database - Provision a Postgres database and inject DATABASE_URL
  if (method === "POST" && subResource === "database") {
    return handleAttachDatabase(siteId);
  }

  // DELETE /api/sites/:id/database[?drop=true] - Stop injecting DATABASE_URL; optionally drop the data
  if (method === "DELETE" && subResource === "database") {
    return handleDetachDatabase(siteId, request);
  }

  // POST /api/sites/:id/analytics - Register the site with Umami and start tracking it
  if (method === "POST" && subResource === "analytics") {
    return handleEnableAnalytics(siteId);
  }

  // DELETE /api/sites/:id/analytics - Stop tracking; collected data stays in Umami
  if (method === "DELETE" && subResource === "analytics") {
    return handleDisableAnalytics(siteId);
  }

  return null;
}

/**
 * Site fields safe to return to the dashboard and MCP. The connection string
 * carries the site's database password and env_vars may carry secrets, so only
 * database attachment is exposed here (env vars have their own dedicated endpoint).
 */
function publicSite<T extends { database_url?: string | null; env_vars?: string }>(site: T) {
  const { database_url, env_vars: _envVars, ...rest } = site;
  return { ...rest, database_attached: !!database_url };
}

/**
 * POST /api/sites/:id/database - Attach a database to a site
 */
async function handleAttachDatabase(siteId: string): Promise<Response> {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  try {
    const updated = await attachDatabase(site);
    return Response.json({
      message: "Database attached. DATABASE_URL is injected on the next deploy.",
      database_name: updated.database_name,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ error: message }, { status: 500 });
  }
}

/**
 * DELETE /api/sites/:id/database - Detach a site's database
 */
async function handleDetachDatabase(siteId: string, request: Request): Promise<Response> {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }
  if (!site.database_name) {
    return Response.json({ error: "Site has no database attached" }, { status: 400 });
  }

  const drop = new URL(request.url).searchParams.get("drop") === "true";
  try {
    await detachDatabase(site, { drop });
    return Response.json({
      message: drop
        ? "Database dropped. Its data is gone."
        : "Database detached. Its data is kept and a later attach reuses it.",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ error: message }, { status: 500 });
  }
}

/**
 * POST /api/sites/:id/analytics - Start tracking a site
 */
async function handleEnableAnalytics(siteId: string): Promise<Response> {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  try {
    await enableAnalytics(site);
    return Response.json({
      message: "Analytics on. New visits show up right away.",
      analytics_dashboard_url: analyticsDashboardUrl(site),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ error: message }, { status: 500 });
  }
}

/**
 * DELETE /api/sites/:id/analytics - Stop tracking a site
 */
function handleDisableAnalytics(siteId: string): Response {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  disableAnalytics(site);
  return Response.json({ message: "Analytics off. Everything collected so far is kept." });
}

/**
 * GET /api/sites - List all sites
 */
function handleListSites(): Response {
  const sites = siteModel.findAll();
  const latestMetrics = containerMetricModel.findLatestBySiteIds(
    sites.map((site) => site.id)
  );

  return Response.json(
    sites.map((site) => {
      const metrics = latestMetrics.get(site.id);
      return {
        ...publicSite(site),
        cpu_pct: metrics?.cpu_pct ?? null,
        mem_pct:
          metrics && metrics.mem_limit_bytes > 0
            ? Math.round((metrics.mem_bytes / metrics.mem_limit_bytes) * 1_000) / 10
            : null,
      };
    })
  );
}

/**
 * Parse a multi-line `KEY=VALUE` text blob into a JSON-encoded env-vars string.
 * Skips blank lines and `#` comments; first `=` splits key from value; trims surrounding whitespace.
 * Invalid keys (not matching `[A-Za-z_][A-Za-z0-9_]*`) are silently dropped — they wouldn't be
 * usable env vars anyway.
 */
export function parseEnvText(envText: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!envText) return out;
  for (const rawLine of envText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // Strip matching surrounding quotes if present (single or double)
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    out[key] = value;
  }
  return out;
}

interface CreateComposeBody {
  source_type: "compose";
  name: string;
  compose_yaml: string;
  primary_service: string;
  primary_port: number;
  env_text?: string;
  persistent_storage?: boolean;
  git_url?: string | null;
  sleep_enabled?: boolean;
  sleep_after_minutes?: number | null;
}

// Permissive shape for the JSON body; narrowed to one of the structured types after parse.
interface RawCreateBody {
  source_type?: string;
  name?: string;
  git_url?: string | null;
  compose_yaml?: string;
  primary_service?: string;
  primary_port?: number;
  env_text?: string;
  persistent_storage?: boolean;
  sleep_enabled?: boolean;
  sleep_after_minutes?: number | null;
}

/**
 * POST /api/sites - Create a new site (github or compose source).
 */
async function handleCreateSite(request: Request): Promise<Response> {
  let body: RawCreateBody;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!body.name || typeof body.name !== "string") {
    return Response.json({ error: "name is required" }, { status: 400 });
  }

  const normalizedName = body.name.trim().toLowerCase();
  if (!isValidSiteName(normalizedName)) {
    return Response.json(
      {
        error:
          "name must be a valid DNS label (1-63 lowercase letters, digits, or internal hyphens)",
      },
      { status: 400 }
    );
  }

  if (
    body.sleep_after_minutes !== undefined &&
    body.sleep_after_minutes !== null &&
    (typeof body.sleep_after_minutes !== "number" ||
      !Number.isInteger(body.sleep_after_minutes) ||
      body.sleep_after_minutes < 1 ||
      body.sleep_after_minutes > 1440)
  ) {
    return Response.json(
      { error: "sleep_after_minutes must be an integer between 1 and 1440" },
      { status: 400 }
    );
  }

  // Check for duplicate name (applies to both source types)
  const existing = siteModel.findByName(normalizedName);
  if (existing) {
    return Response.json(
      { error: "Site with this name already exists" },
      { status: 409 }
    );
  }

  if (body.source_type === "compose") {
    return handleCreateComposeSite({
      source_type: "compose",
      name: normalizedName,
      compose_yaml: body.compose_yaml ?? "",
      primary_service: body.primary_service ?? "",
      primary_port: body.primary_port as number,
      env_text: body.env_text,
      persistent_storage: body.persistent_storage,
      git_url: body.git_url ?? null,
      sleep_enabled: body.sleep_enabled,
      sleep_after_minutes: body.sleep_after_minutes ?? null,
    });
  }

  // Default to github source
  if (!body.git_url || typeof body.git_url !== "string") {
    return Response.json({ error: "git_url is required" }, { status: 400 });
  }

  const site = siteModel.create({
    name: normalizedName,
    git_url: body.git_url,
    type: "auto",
    sleep_enabled: body.sleep_enabled,
    sleep_after_minutes: body.sleep_after_minutes ?? null,
  });

  return Response.json(publicSite(site), { status: 201 });
}

type ValidationResult =
  | { ok: true }
  | { ok: false; error: string; code?: string };

/**
 * Validate the inputs for a compose-source create request.
 * Pure function — no DB or filesystem access. Exposed for unit tests.
 */
export function validateCreateComposeBody(body: CreateComposeBody): ValidationResult {
  if (!body.compose_yaml || !body.primary_service || body.primary_port == null) {
    return {
      ok: false,
      error: "compose_yaml, primary_service, and primary_port are all required",
    };
  }
  let parsed: ReturnType<typeof parseComposeFile>;
  try {
    parsed = parseComposeFile(body.compose_yaml);
  } catch (err) {
    if (err instanceof ComposeError) {
      return { ok: false, error: err.message, code: err.code };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid compose file",
    };
  }
  const primary = parsed.services.find((s) => s.name === body.primary_service);
  if (!primary) {
    return {
      ok: false,
      error: `Primary service "${body.primary_service}" is not present in the compose file`,
    };
  }
  if (!primary.ports.includes(body.primary_port)) {
    return {
      ok: false,
      error: `Primary service "${body.primary_service}" does not declare port ${body.primary_port}. Available: ${primary.ports.join(", ") || "none"}`,
    };
  }
  return { ok: true };
}

function handleCreateComposeSite(body: CreateComposeBody): Response {
  const v = validateCreateComposeBody(body);
  if (!v.ok) {
    return Response.json(
      v.code ? { error: v.error, code: v.code } : { error: v.error },
      { status: 400 }
    );
  }

  const envVars = parseEnvText(body.env_text ?? "");

  const site = siteModel.create({
    name: body.name,
    git_url: body.git_url ?? null,
    type: "compose",
    env_vars: JSON.stringify(envVars),
    persistent_storage: body.persistent_storage ?? false,
    sleep_enabled: body.sleep_enabled,
    sleep_after_minutes: body.sleep_after_minutes ?? null,
    compose_yaml: body.compose_yaml,
    primary_service: body.primary_service,
    primary_port: body.primary_port,
  });

  return Response.json(publicSite(site), { status: 201 });
}

/**
 * GET /api/sites/:id - Get a single site
 */
function handleGetSite(siteId: string): Response {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }
  return Response.json({
    ...publicSite(site),
    analytics_dashboard_url: analyticsDashboardUrl(site),
  });
}

const PATCH_ALLOWED_FIELDS = new Set([
  "name",
  "git_url",
  "branch",
  "type",
  "visibility",
  "env_vars",
  "persistent_storage",
  "autodeploy",
  "custom_domains",
  "build_sources",
  "sleep_enabled",
  "sleep_after_minutes",
  "compose_yaml",
  "primary_service",
  "primary_port",
  "deploy_group_id",
]);

/**
 * PATCH /api/sites/:id - Update a site
 */
async function handleUpdateSite(
  siteId: string,
  request: Request
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const existing = siteModel.findById(siteId);
  if (!existing) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  // Filter to allowed user-configurable fields so callers cannot overwrite status/port/database_url
  const updates: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (PATCH_ALLOWED_FIELDS.has(key)) {
      updates[key] = value;
    }
  }

  if (updates.name !== undefined) {
    if (typeof updates.name !== "string") {
      return Response.json({ error: "name must be a string" }, { status: 400 });
    }
    const normalizedName = updates.name.trim().toLowerCase();
    if (!isValidSiteName(normalizedName)) {
      return Response.json(
        {
          error:
            "name must be a valid DNS label (1-63 lowercase letters, digits, or internal hyphens)",
        },
        { status: 400 }
      );
    }
    if (normalizedName !== existing.name) {
      const conflict = siteModel.findByName(normalizedName);
      if (conflict && conflict.id !== siteId) {
        return Response.json(
          { error: "Site with this name already exists" },
          { status: 409 }
        );
      }
    }
    updates.name = normalizedName;
  }

  if (updates.visibility !== undefined) {
    if (updates.visibility !== "public" && updates.visibility !== "private") {
      return Response.json(
        { error: "visibility must be 'public' or 'private'" },
        { status: 400 }
      );
    }
  }

  if (updates.sleep_after_minutes !== undefined && updates.sleep_after_minutes !== null) {
    if (
      typeof updates.sleep_after_minutes !== "number" ||
      !Number.isInteger(updates.sleep_after_minutes) ||
      updates.sleep_after_minutes < 1 ||
      updates.sleep_after_minutes > 1440
    ) {
      return Response.json(
        { error: "sleep_after_minutes must be an integer between 1 and 1440" },
        { status: 400 }
      );
    }
  }

  if (updates.custom_domains !== undefined) {
    if (!Array.isArray(updates.custom_domains)) {
      return Response.json(
        { error: "custom_domains must be an array of hostnames" },
        { status: 400 }
      );
    }
    const cleanedDomains: string[] = [];
    for (const d of updates.custom_domains) {
      if (typeof d !== "string") {
        return Response.json(
          { error: "Each custom domain must be a string" },
          { status: 400 }
        );
      }
      const trimmed = d.trim().toLowerCase();
      if (!trimmed) continue;
      if (typeof isValidHostname === "function" && !isValidHostname(trimmed)) {
        return Response.json(
          { error: `Invalid custom domain: ${trimmed}` },
          { status: 400 }
        );
      }
      cleanedDomains.push(trimmed);
    }
    updates.custom_domains = cleanedDomains;
  }

  if (updates.env_vars !== undefined) {
    if (typeof updates.env_vars !== "string") {
      return Response.json(
        { error: "env_vars must be a JSON object string" },
        { status: 400 }
      );
    }
    try {
      const parsed = JSON.parse(updates.env_vars);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return Response.json(
          { error: "env_vars must be a JSON object" },
          { status: 400 }
        );
      }
    } catch {
      return Response.json(
        { error: "env_vars must be valid JSON" },
        { status: 400 }
      );
    }
  }

  if (updates.build_sources !== undefined) {
    try {
      updates.build_sources = validateBuildSources(updates.build_sources);
    } catch (err) {
      return Response.json(
        { error: err instanceof Error ? err.message : String(err) },
        { status: 400 }
      );
    }
  }

  if (
    updates.compose_yaml !== undefined ||
    updates.primary_service !== undefined ||
    updates.primary_port !== undefined
  ) {
    const nextYaml =
      typeof updates.compose_yaml === "string"
        ? updates.compose_yaml
        : existing.compose_yaml ?? "";
    const nextService =
      typeof updates.primary_service === "string"
        ? updates.primary_service
        : existing.primary_service ?? "";
    const nextPort =
      typeof updates.primary_port === "number"
        ? updates.primary_port
        : (existing.primary_port as number);

    if (nextYaml) {
      const validation = validateCreateComposeBody({
        source_type: "compose",
        name: existing.name,
        compose_yaml: nextYaml,
        primary_service: nextService,
        primary_port: nextPort,
      });
      if (!validation.ok) {
        return Response.json(
          validation.code
            ? { error: validation.error, code: validation.code }
            : { error: validation.error },
          { status: 400 }
        );
      }
    }
  }

  const site = siteModel.update(siteId, updates);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  return Response.json(publicSite(site));
}

/**
 * DELETE /api/sites/:id - Delete a site
 */
async function handleDeleteSite(siteId: string): Promise<Response> {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  // Cancel any in-flight deployments before tearing down containers
  try {
    if (typeof cancelActiveSiteDeployments === "function") {
      cancelActiveSiteDeployments(siteId);
    }
  } catch (err) {
    info(`Failed to cancel active deployments for ${site.name}: ${err}`);
  }

  // Tear down runtime + on-disk artifacts. teardownSite handles container/compose-project cleanup
  // plus the data directory. We always run it, even if status !== running, so leftover containers
  // from a previously stopped site get cleaned up too.
  try {
    await teardownSite(site);
    info(`Teardown complete for ${site.name}`);
  } catch (err) {
    // Continue with DB deletion even if teardown had partial failures
    info(`Teardown for ${site.name} reported: ${err}`);
  }

  // Clear primary_site setting if this site was configured as the apex primary site
  try {
    if (
      settingsModel &&
      typeof settingsModel.get === "function" &&
      typeof settingsModel.delete === "function"
    ) {
      const currentPrimary = settingsModel.get("primary_site");
      if (currentPrimary === site.id || currentPrimary === site.name) {
        settingsModel.delete("primary_site");
      }
    }
  } catch (err) {
    info(`Could not check primary_site setting on delete: ${err}`);
  }

  // Delete site from database
  const deleted = siteModel.delete(siteId);
  if (!deleted) {
    return Response.json({ error: "Failed to delete site" }, { status: 500 });
  }

  return new Response(null, { status: 204 });
}

/**
 * GET /api/sites/:id/logs - Get logs for a site
 */
async function handleGetLogs(
  siteId: string,
  request: Request
): Promise<Response> {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  const url = new URL(request.url);
  const type = url.searchParams.get("type") as "build" | "runtime" | null;
  const limitParam = url.searchParams.get("limit");
  const parsedLimit = limitParam ? parseInt(limitParam, 10) : 50;
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(1, parsedLimit), 1000)
    : 50;

  // For runtime logs, fetch directly from Docker container
  if (type === "runtime") {
    if (site.status !== "running") {
      return Response.json([]);
    }
    try {
      const dockerLogs = await getSiteLogs(site, limit);
      // Format as log entries for consistent frontend handling
      const lines = dockerLogs.split("\n").filter((line) => line.trim());
      const logs = lines.map((line, i) => ({
        id: `runtime-${i}`,
        content: line,
        timestamp: new Date().toISOString(),
        type: "runtime",
      }));
      return Response.json(logs);
    } catch (err) {
      return Response.json([
        {
          id: "error",
          content: `Failed to fetch container logs: ${err}`,
          timestamp: new Date().toISOString(),
          type: "runtime",
        },
      ]);
    }
  }

  // For build logs, use database
  const logs = type
    ? logModel.findBySiteIdAndType(siteId, type, limit)
    : logModel.findBySiteId(siteId, limit);

  return Response.json(logs);
}

/**
 * POST /api/sites/:id/deploy - Trigger a deployment
 */
function handleDeploySite(siteId: string): Response {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  // Trigger deployment in background
  deploySite(siteId)
    .then((result) => {
      if (!result.success) {
        error(`Deployment failed for ${site.name}: ${result.error}`);
      }
    })
    .catch((err) => {
      error(`Deployment error for ${site.name}: ${err}`);
    });

  return Response.json({ message: "Deployment triggered", site_id: siteId });
}

/**
 * POST /api/sites/:id/wake - Wake a sleeping site
 */
function handleWakeSite(siteId: string): Response {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  if (site.status === "running") {
    return Response.json({
      message: "Site is already running",
      site_id: siteId,
      status: site.status,
    });
  }

  if (site.status !== "sleeping") {
    return Response.json(
      { error: `Site cannot be woken from status '${site.status}'` },
      { status: 400 }
    );
  }

  wakeSite(siteId).catch((err) => {
    error(`Wake error for ${site.name}: ${err}`);
  });

  return Response.json({
    message: "Wake triggered",
    site_id: siteId,
    status: "waking",
  });
}

/**
 * POST /api/sites/:id/share - Create a share link
 */
async function handleCreateShareLink(
  siteId: string,
  request: Request
): Promise<Response> {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  let hours = 24;
  try {
    const body = await request.json();
    if (body && typeof body.hours === "number" && Number.isFinite(body.hours)) {
      hours = Math.min(Math.max(1, body.hours), 8760);
    }
  } catch {
    // Empty body is fine, use default hours
  }

  const shareLink = shareLinkModel.create(siteId, hours);

  return Response.json(
    { token: shareLink.token, expires_at: shareLink.expires_at },
    { status: 201 }
  );
}

/**
 * GET /api/sites/:id/env - Get environment variables
 */
function handleGetEnvVars(siteId: string): Response {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  // Parse user-defined env vars
  let userEnvVars: Record<string, string> = {};
  if (site.env_vars) {
    try {
      userEnvVars = JSON.parse(site.env_vars);
    } catch {
      userEnvVars = {};
    }
  }

  // Build system env vars (these are injected at runtime)
  const systemEnvVars: Record<string, string> = {};
  if (site.port) {
    systemEnvVars.PORT = String(site.port);
  }
  if (site.persistent_storage) {
    systemEnvVars.DATA_DIR = "/data";
  }
  if (site.database_url) {
    systemEnvVars.DATABASE_URL = site.database_url;
  }

  return Response.json({
    user: userEnvVars,
    system: systemEnvVars,
  });
}

/**
 * PATCH /api/sites/:id/env - Update environment variables
 */
async function handleUpdateEnvVars(
  siteId: string,
  request: Request
): Promise<Response> {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  let envVars: Record<string, unknown>;
  try {
    envVars = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!envVars || typeof envVars !== "object" || Array.isArray(envVars)) {
    return Response.json(
      { error: "Environment variables must be a key-value object" },
      { status: 400 }
    );
  }

  const sanitized: Record<string, string> = {};
  for (const [k, v] of Object.entries(envVars)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      return Response.json(
        { error: `Invalid environment variable name: ${k}` },
        { status: 400 }
      );
    }
    if (typeof v !== "string") {
      return Response.json(
        { error: `Environment variable ${k} must be a string` },
        { status: 400 }
      );
    }
    sanitized[k] = v;
  }

  // Merge with existing env vars
  let existingEnv: Record<string, string> = {};
  try {
    existingEnv = JSON.parse(site.env_vars);
  } catch {
    existingEnv = {};
  }

  const mergedEnv = { ...existingEnv, ...sanitized };
  siteModel.update(siteId, {
    env_vars: JSON.stringify(mergedEnv),
  });

  return Response.json({
    message: "Environment variables updated",
    env_vars: mergedEnv,
  });
}

/**
 * GET /api/sites/:id/build-sources - List the directories overlaid onto the build
 */
function handleGetBuildSources(siteId: string): Response {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  return Response.json({ build_sources: parseBuildSources(site) });
}

/**
 * PUT /api/sites/:id/build-sources - Replace the full list of build sources
 */
async function handleSetBuildSources(
  siteId: string,
  request: Request
): Promise<Response> {
  const site = siteModel.findById(siteId);
  if (!site) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }

  let body: { build_sources?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  let buildSources: BuildSource[];
  try {
    buildSources = validateBuildSources(body.build_sources ?? []);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 }
    );
  }

  siteModel.update(siteId, { build_sources: buildSources });

  return Response.json({
    message: "Build sources updated. They take effect on the next deploy.",
    build_sources: buildSources,
  });
}
