// ABOUTME: REST API endpoint for server settings.
// ABOUTME: Provides domain configuration, GitHub token, and other server-level settings.

import {
  encrypt,
  isValidHostname,
  settingsModel,
  updateCaddyConfig,
} from "@keithk/deploy-core";
import {
  DATABASE_URL_SETTING,
  describeDatabaseServer,
  getDatabaseServerUrl,
  isPostgresUrl,
} from "../services/database";
import {
  connectAnalytics,
  disconnectAnalytics,
  getAnalyticsSite,
} from "../services/analytics";
import { getGitHubToken, setGitHubToken } from "../utils/github-token";

/**
 * Handle /api/settings requests
 * Auth is handled centrally in handleApiRequest (handlers.ts).
 * Returns Response if handled, null if not a settings request
 */
export async function handleSettingsApi(
  request: Request
): Promise<Response | null> {
  const method = request.method;

  // GET /api/settings - get all settings
  if (method === "GET") {
    const settings = settingsModel.getAll();
    return Response.json({
      domain: settings.domain || process.env.PROJECT_DOMAIN || "localhost",
      github_configured: !!getGitHubToken(),
      ...databaseServerSummary(),
      analytics_site: getAnalyticsSite()?.name ?? null,
      primary_site: settings.primary_site || null,
      // Build resource settings
      build_nice_level: parseInt(settings.build_nice_level || process.env.BUILD_NICE_LEVEL || "10", 10),
      build_io_class: settings.build_io_class || process.env.BUILD_IO_CLASS || "idle",
      build_max_parallelism: parseInt(settings.build_max_parallelism || process.env.BUILD_MAX_PARALLELISM || "2", 10),
      // Sleep/wake defaults
      sleep_enabled_default: settings.sleep_enabled_default === "1",
      sleep_after_minutes_default: parseInt(settings.sleep_after_minutes_default || "30", 10),
      // Don't expose the actual token
    });
  }

  // PUT /api/settings - update settings
  if (method === "PUT" || method === "PATCH") {
    let body: Record<string, any>;
    try {
      body = await request.json();
    } catch {
      return Response.json(
        { error: "Invalid request body" },
        { status: 400 }
      );
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json(
        { error: "Invalid request body" },
        { status: 400 }
      );
    }

    try {
      // Handle github_token (encrypted at rest)
      if (body.github_token !== undefined) {
        if (typeof body.github_token === "string" && body.github_token.trim()) {
          setGitHubToken(body.github_token.trim());
        } else {
          setGitHubToken(null);
        }
      }

      // Handle database_url: the admin connection string sites' databases are provisioned on
      if (body.database_url !== undefined) {
        if (body.database_url) {
          if (!isPostgresUrl(String(body.database_url))) {
            return Response.json(
              { error: "database_url must be a postgres:// connection string" },
              { status: 400 }
            );
          }
          settingsModel.set(DATABASE_URL_SETTING, encrypt(String(body.database_url)));
        } else {
          settingsModel.delete(DATABASE_URL_SETTING);
        }
      }

      // Handle analytics: the site running Umami, and the Umami login Deploy registers sites with
      if (body.analytics !== undefined) {
        if (body.analytics) {
          const { site_id, username, password } = body.analytics;
          if (!site_id || !username || !password) {
            return Response.json(
              { error: "analytics needs site_id, username, and password" },
              { status: 400 }
            );
          }
          await connectAnalytics(String(site_id), String(username), String(password));
        } else {
          disconnectAnalytics();
        }
      }

      // Handle primary_site
      if (body.primary_site !== undefined) {
        if (body.primary_site) {
          settingsModel.set("primary_site", String(body.primary_site).trim());
        } else {
          settingsModel.delete("primary_site");
        }
      }

      // Handle domain
      let caddyMessage: string | undefined;
      if (body.domain !== undefined) {
        if (body.domain) {
          const domain = String(body.domain).trim().toLowerCase();
          if (typeof isValidHostname === "function" && !isValidHostname(domain)) {
            return Response.json(
              { error: "Invalid domain hostname" },
              { status: 400 }
            );
          }
          settingsModel.set("domain", domain);

          // Regenerate Caddyfile with new domain
          const caddyResult = await updateCaddyConfig({
            domain,
            sitesDir: process.env.ROOT_DIR || "./sites",
            port: parseInt(process.env.PORT || "3000", 10),
          });

          caddyMessage = caddyResult.message;
        } else {
          settingsModel.delete("domain");
        }
      }

      // Handle build resource settings
      if (body.build_nice_level !== undefined) {
        const level = parseInt(body.build_nice_level, 10);
        if (Number.isInteger(level) && level >= 0 && level <= 19) {
          settingsModel.set("build_nice_level", String(level));
        }
      }

      if (body.build_io_class !== undefined) {
        if (["idle", "best-effort", "realtime"].includes(body.build_io_class)) {
          settingsModel.set("build_io_class", body.build_io_class);
        }
      }

      if (body.build_max_parallelism !== undefined) {
        const parallelism = parseInt(body.build_max_parallelism, 10);
        if (Number.isInteger(parallelism) && parallelism >= 1 && parallelism <= 16) {
          settingsModel.set("build_max_parallelism", String(parallelism));
        }
      }

      // Handle sleep/wake defaults
      if (body.sleep_enabled_default !== undefined) {
        settingsModel.set("sleep_enabled_default", body.sleep_enabled_default ? "1" : "0");
      }

      if (body.sleep_after_minutes_default !== undefined) {
        const minutes = parseInt(body.sleep_after_minutes_default, 10);
        if ([5, 30, 60].includes(minutes)) {
          settingsModel.set("sleep_after_minutes_default", String(minutes));
        }
      }

      return Response.json({
        success: true,
        domain: settingsModel.get("domain") || process.env.PROJECT_DOMAIN || "localhost",
        github_configured: !!getGitHubToken(),
        ...databaseServerSummary(),
        analytics_site: getAnalyticsSite()?.name ?? null,
        primary_site: settingsModel.get("primary_site") || null,
        build_nice_level: parseInt(settingsModel.get("build_nice_level") || "10", 10),
        build_io_class: settingsModel.get("build_io_class") || "idle",
        build_max_parallelism: parseInt(settingsModel.get("build_max_parallelism") || "2", 10),
        sleep_enabled_default: settingsModel.get("sleep_enabled_default") === "1",
        sleep_after_minutes_default: parseInt(settingsModel.get("sleep_after_minutes_default") || "30", 10),
        caddy_updated: caddyMessage,
      });
    } catch (err) {
      return Response.json(
        { error: err instanceof Error ? err.message : "Failed to update settings" },
        { status: 500 }
      );
    }
  }

  return null;
}

/** Whether a database server is registered, and where it is, without credentials. */
function databaseServerSummary(): { database_configured: boolean; database_server: string | null } {
  const url = getDatabaseServerUrl();
  if (!url) return { database_configured: false, database_server: null };
  try {
    return { database_configured: true, database_server: describeDatabaseServer(url) };
  } catch {
    return { database_configured: true, database_server: null };
  }
}
