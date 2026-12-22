// ABOUTME: Model for Site CRUD operations against the sites table.
// ABOUTME: Provides create, read, update, delete, and status management for deployed sites.

import { randomUUID } from "node:crypto";
import { Database } from "../database";
import type { BuildSource, Site } from "../schema";
import { encrypt, decrypt, isEncryptedValue } from "../../utils/crypto";
import { error as logError } from "../../utils/logging";

/** Decrypt a site's secrets (env JSON, database URL) after a query that bypasses SiteModel. */
export function decryptSiteEnvVars(site: Site): Site {
  if (site.env_vars) {
    try {
      site.env_vars = decrypt(site.env_vars);
    } catch (err) {
      logError(`Failed to decrypt env_vars for site ${site.name} (${site.id}): ${err}`);
    }
  }
  if (site.database_url) {
    try {
      site.database_url = decrypt(site.database_url);
    } catch (err) {
      logError(`Failed to decrypt database_url for site ${site.name} (${site.id}): ${err}`);
    }
  }
  return site;
}

/**
 * Data required to create a new site
 */
export interface CreateSiteData {
  name: string;
  git_url?: string | null;
  type: "auto" | "passthrough" | "compose";
  branch?: string;
  visibility?: "public" | "private";
  env_vars?: string;
  persistent_storage?: boolean;
  autodeploy?: boolean;
  sleep_enabled?: boolean;
  sleep_after_minutes?: number | null;
  compose_yaml?: string | null;
  primary_service?: string | null;
  primary_port?: number | null;
  custom_domains?: string[];
  build_sources?: BuildSource[];
  database_name?: string | null;
  database_url?: string | null;
}

/**
 * Data for updating an existing site
 */
export interface UpdateSiteData {
  name?: string;
  git_url?: string | null;
  type?: "auto" | "passthrough" | "compose";
  branch?: string;
  visibility?: "public" | "private";
  env_vars?: string;
  persistent_storage?: boolean;
  autodeploy?: boolean;
  sleep_enabled?: boolean;
  sleep_after_minutes?: number | null;
  compose_yaml?: string | null;
  primary_service?: string | null;
  primary_port?: number | null;
  custom_domains?: string[];
  build_sources?: BuildSource[];
  database_name?: string | null;
  database_url?: string | null;
  analytics_enabled?: boolean;
}

/**
 * Site model for managing site records in the database
 */
export class SiteModel {
  private get db(): Database {
    return Database.getInstance();
  }

  /**
   * Encrypt the env_vars JSON string for storage at rest.
   * Refuses to double-encrypt an already-encrypted blob (e.g. if read failed to decrypt).
   */
  private encryptEnvVars(envVars: string): string {
    if (!envVars || isEncryptedValue(envVars)) return envVars;
    return encrypt(envVars);
  }

  /**
   * Decrypt env_vars on an array of Site objects.
   */
  private decryptSites(sites: Site[]): Site[] {
    return sites.map(decryptSiteEnvVars);
  }

  /**
   * Create a new site
   */
  public create(data: CreateSiteData): Site {
    const id = randomUUID();
    const now = new Date().toISOString();

    const site: Site = {
      id,
      name: data.name,
      git_url: data.git_url ?? null,
      branch: data.branch ?? "main",
      type: data.type,
      visibility: data.visibility ?? "private",
      status: "stopped",
      container_id: null,
      port: null,
      env_vars: data.env_vars ?? "{}",
      persistent_storage: data.persistent_storage ? 1 : 0,
      autodeploy: data.autodeploy ? 1 : 0,
      created_at: now,
      last_deployed_at: null,
      sleep_enabled: data.sleep_enabled ? 1 : 0,
      sleep_after_minutes: data.sleep_after_minutes ?? null,
      last_request_at: null,
      compose_yaml: data.compose_yaml ?? null,
      primary_service: data.primary_service ?? null,
      primary_port: data.primary_port ?? null,
      custom_domains: JSON.stringify(data.custom_domains ?? []),
      build_sources: JSON.stringify(data.build_sources ?? []),
      database_name: data.database_name ?? null,
      database_url: data.database_url ?? null,
      analytics_enabled: 0,
    };

    const stmt = this.db.prepare(`
      INSERT INTO sites (id, name, git_url, branch, type, visibility, status, container_id, port, env_vars, persistent_storage, autodeploy, created_at, last_deployed_at, sleep_enabled, sleep_after_minutes, last_request_at, compose_yaml, primary_service, primary_port, custom_domains, build_sources, database_name, database_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      site.id,
      site.name,
      site.git_url,
      site.branch,
      site.type,
      site.visibility,
      site.status,
      site.container_id,
      site.port,
      this.encryptEnvVars(site.env_vars),
      site.persistent_storage,
      site.autodeploy,
      site.created_at,
      site.last_deployed_at,
      site.sleep_enabled,
      site.sleep_after_minutes,
      site.last_request_at,
      site.compose_yaml,
      site.primary_service,
      site.primary_port,
      site.custom_domains,
      site.build_sources,
      site.database_name,
      site.database_url ? this.encryptEnvVars(site.database_url) : null
    );

    return site;
  }

  /**
   * Find a site by ID
   */
  public findById(id: string): Site | null {
    const results = this.db.query<Site>(
      `SELECT * FROM sites WHERE id = ? LIMIT 1`,
      [id]
    );
    return results.length > 0 ? decryptSiteEnvVars(results[0]) : null;
  }

  /**
   * Find a site by name
   */
  public findByName(name: string): Site | null {
    const results = this.db.query<Site>(
      `SELECT * FROM sites WHERE name = ? LIMIT 1`,
      [name]
    );
    return results.length > 0 ? decryptSiteEnvVars(results[0]) : null;
  }

  /**
   * Find all sites
   */
  public findAll(): Site[] {
    const results = this.db.query<Site>(`SELECT * FROM sites`);
    return this.decryptSites(results);
  }

  /**
   * Normalize a git URL to canonical form for comparison.
   * Converts HTTPS, HTTP, ssh://, git://, and SCP-style git@host:owner/repo URLs
   * into `host/owner/repo`.
   */
  private normalizeGitUrl(url: string): string {
    const trimmed = url.trim().replace(/\/+$/, "");

    // Standard URL schemes (https://, http://, ssh://, git://)
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        const path = parsed.pathname.replace(/^\/+/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
        return `${parsed.hostname.toLowerCase()}/${path.toLowerCase()}`;
      } catch {
        // Fall through to legacy string normalization
      }
    }

    // SCP-style git@github.com:owner/repo.git
    const scpMatch = trimmed.match(/^(?:[^@]+@)?([^:]+):(.+)$/);
    if (scpMatch) {
      const host = scpMatch[1].toLowerCase();
      const path = scpMatch[2].replace(/^\/+/, "").replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();
      return `${host}/${path}`;
    }

    return trimmed
      .toLowerCase()
      .replace(/\.git$/, "")
      .replace(/\/+$/, "");
  }

  /**
   * Find a site by git URL (with normalization for matching)
   */
  public findByGitUrl(gitUrl: string): Site | null {
    return this.findAllByGitUrl(gitUrl)[0] ?? null;
  }

  /**
   * Find all sites sharing a git URL (supports monorepos & multi-branch sites).
   */
  public findAllByGitUrl(gitUrl: string): Site[] {
    const normalizedSearch = this.normalizeGitUrl(gitUrl);
    return this.findAll().filter(
      (site) => site.git_url && this.normalizeGitUrl(site.git_url) === normalizedSearch
    );
  }

  /**
   * Update a site by ID
   */
  public update(id: string, data: UpdateSiteData): Site | null {
    const existing = this.findById(id);
    if (!existing) {
      return null;
    }

    const updates: string[] = [];
    const values: (string | number | null)[] = [];

    if (data.name !== undefined) {
      updates.push("name = ?");
      values.push(data.name);
    }
    if (data.git_url !== undefined) {
      updates.push("git_url = ?");
      values.push(data.git_url);
    }
    if (data.type !== undefined) {
      updates.push("type = ?");
      values.push(data.type);
    }
    if (data.branch !== undefined) {
      updates.push("branch = ?");
      values.push(data.branch);
    }
    if (data.visibility !== undefined) {
      updates.push("visibility = ?");
      values.push(data.visibility);
    }
    if (data.env_vars !== undefined) {
      updates.push("env_vars = ?");
      values.push(this.encryptEnvVars(data.env_vars));
    }
    if (data.persistent_storage !== undefined) {
      updates.push("persistent_storage = ?");
      values.push(data.persistent_storage ? 1 : 0);
    }
    if (data.autodeploy !== undefined) {
      updates.push("autodeploy = ?");
      values.push(data.autodeploy ? 1 : 0);
    }
    if (data.sleep_enabled !== undefined) {
      updates.push("sleep_enabled = ?");
      values.push(data.sleep_enabled ? 1 : 0);
    }
    if (data.sleep_after_minutes !== undefined) {
      updates.push("sleep_after_minutes = ?");
      values.push(data.sleep_after_minutes);
    }
    if (data.compose_yaml !== undefined) {
      updates.push("compose_yaml = ?");
      values.push(data.compose_yaml);
    }
    if (data.primary_service !== undefined) {
      updates.push("primary_service = ?");
      values.push(data.primary_service);
    }
    if (data.primary_port !== undefined) {
      updates.push("primary_port = ?");
      values.push(data.primary_port);
    }
    if (data.custom_domains !== undefined) {
      updates.push("custom_domains = ?");
      values.push(JSON.stringify(data.custom_domains));
    }
    if (data.build_sources !== undefined) {
      updates.push("build_sources = ?");
      values.push(JSON.stringify(data.build_sources));
    }
    if (data.database_name !== undefined) {
      updates.push("database_name = ?");
      values.push(data.database_name);
    }
    if (data.database_url !== undefined) {
      updates.push("database_url = ?");
      values.push(data.database_url ? this.encryptEnvVars(data.database_url) : null);
    }
    if (data.analytics_enabled !== undefined) {
      updates.push("analytics_enabled = ?");
      values.push(data.analytics_enabled ? 1 : 0);
    }

    if (updates.length === 0) {
      return existing;
    }

    values.push(id);
    const stmt = this.db.prepare(
      `UPDATE sites SET ${updates.join(", ")} WHERE id = ?`
    );
    stmt.run(...values);

    return this.findById(id);
  }

  /**
   * Delete a site by ID
   */
  public delete(id: string): boolean {
    const existing = this.findById(id);
    if (!existing) {
      return false;
    }

    const stmt = this.db.prepare(`DELETE FROM sites WHERE id = ?`);
    stmt.run(id);
    return true;
  }

  /**
   * Update site status and optionally container_id and/or port.
   * Only fields explicitly passed (not undefined) are modified; pass null to clear.
   */
  public updateStatus(
    id: string,
    status: Site["status"],
    containerId?: string | null,
    port?: number | null
  ): void {
    const sets = ["status = ?"];
    const values: (string | number | null)[] = [status];

    if (containerId !== undefined) {
      sets.push("container_id = ?");
      values.push(containerId);
    }
    if (port !== undefined) {
      sets.push("port = ?");
      values.push(port);
    }

    values.push(id);
    const stmt = this.db.prepare(`UPDATE sites SET ${sets.join(", ")} WHERE id = ?`);
    stmt.run(...values);
  }

  /**
   * Mark a site as deployed with current UTC ISO-8601 timestamp
   */
  public markDeployed(id: string): void {
    const stmt = this.db.prepare(`
      UPDATE sites SET last_deployed_at = ? WHERE id = ?
    `);
    stmt.run(new Date().toISOString(), id);
  }

  /**
   * Update the last_request_at timestamp for a site (UTC ISO-8601)
   */
  public updateLastRequest(siteId: string): void {
    const stmt = this.db.prepare(`
      UPDATE sites SET last_request_at = ? WHERE id = ?
    `);
    stmt.run(new Date().toISOString(), siteId);
  }

  /**
   * Find running sites with sleep enabled where last_request_at is past their threshold.
   * Uses the site's sleep_after_minutes, falling back to the server default setting.
   */
  public findSleepEligible(): Site[] {
    const results = this.db.query<Site>(`
      SELECT s.* FROM sites s
      LEFT JOIN settings st ON st.key = 'sleep_after_minutes_default'
      WHERE s.status = 'running'
        AND s.sleep_enabled = 1
        AND s.last_request_at IS NOT NULL
        AND datetime(s.last_request_at, '+' || COALESCE(s.sleep_after_minutes, CAST(COALESCE(st.value, '30') AS INTEGER)) || ' minutes') <= datetime('now')
    `);
    return this.decryptSites(results);
  }
}

/**
 * Parse a site's custom_domains JSON column into a string array.
 * Falls back to an empty array on malformed JSON.
 */
export function parseCustomDomains(site: Site): string[] {
  try {
    const domains = JSON.parse(site.custom_domains);
    return Array.isArray(domains) ? domains : [];
  } catch {
    return [];
  }
}

/**
 * True when `host` is covered by a custom-domain entry. An entry is either an
 * exact hostname or a wildcard like `*.example.com`, which matches exactly one
 * label below it (`a.example.com`, not `a.b.example.com` or `example.com`).
 */
export function domainMatches(entry: string, host: string): boolean {
  const pattern = entry.trim().toLowerCase();
  const target = host.trim().toLowerCase();
  if (!pattern || !target) return false;
  if (pattern === target) return true;
  if (!pattern.startsWith("*.")) return false;

  const base = pattern.slice(2);
  if (!target.endsWith(`.${base}`)) return false;
  const label = target.slice(0, -(base.length + 1));
  return label.length > 0 && !label.includes(".");
}

/**
 * True when any of the site's custom domains covers `host`.
 */
export function siteHasDomain(site: Site, host: string): boolean {
  return parseCustomDomains(site).some((entry) => domainMatches(entry, host));
}

/**
 * The site that owns `host`: an exact custom-domain entry beats a wildcard
 * one, so `pds.example.com` on one site is not swallowed by `*.example.com`
 * on another.
 */
export function findSiteForHost(sites: Site[], host: string): Site | undefined {
  const target = host.trim().toLowerCase();
  const exact = sites.find((site) =>
    parseCustomDomains(site).some((entry) => entry.trim().toLowerCase() === target)
  );
  return exact ?? sites.find((site) => siteHasDomain(site, host));
}

/**
 * Parse a site's build_sources JSON column into an array.
 * Falls back to an empty array on malformed JSON.
 */
export function parseBuildSources(site: Site): BuildSource[] {
  try {
    const sources = JSON.parse(site.build_sources || "[]");
    return Array.isArray(sources) ? sources : [];
  } catch {
    return [];
  }
}

// Export a singleton instance
export const siteModel = new SiteModel();
