import { countPageview } from "./pageviews";
import type { SiteConfig, Site } from "@keithk/deploy-core";
import type { Server } from "bun";

// WebSocket data type for proxy connections
interface WsProxyData {
  targetWs: WebSocket;
  targetPort: number;
}
import { siteModel, findSiteForHost } from "@keithk/deploy-core";
import { ActionRegistry } from "../actions/registry";
import { join, resolve, sep } from "path";
import { existsSync } from "fs";
import { proxyRequest } from "../utils/proxy";
import { checkSiteAccess } from "../middleware/auth";
import { renderDeployScreen } from "../pages/deploy-screen";
import { wakeSite } from "../services/wake";

// Throttle updateLastRequest to once per minute per site
const lastRequestCache = new Map<string, number>();
const LAST_REQUEST_THROTTLE_MS = 60_000;

function throttledUpdateLastRequest(siteId: string): void {
  const now = Date.now();
  const lastUpdate = lastRequestCache.get(siteId);
  if (lastUpdate && now - lastUpdate < LAST_REQUEST_THROTTLE_MS) {
    return;
  }
  lastRequestCache.set(siteId, now);
  siteModel.updateLastRequest(siteId);
}

/**
 * Safely resolve a URL pathname inside a base directory, blocking `..`,
 * double-slash absolute resets (`//etc/passwd`), null bytes, and sibling
 * directory prefix collisions (`/dir` vs `/dir-other`).
 */
export function resolveSafeStaticPath(
  baseDir: string,
  pathname: string
): { path: string } | { error: Response } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { error: new Response("Bad Request", { status: 400 }) };
  }

  if (decoded.includes("\0")) {
    return { error: new Response("Forbidden", { status: 403 }) };
  }

  const root = resolve(baseDir);
  const relativePath = decoded.replace(/^\/+/, "");
  const resolved = resolve(root, relativePath);

  if (resolved !== root && !resolved.startsWith(root + sep)) {
    return { error: new Response("Forbidden", { status: 403 }) };
  }

  return { path: resolved };
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Type definition for the routing configuration
export interface RoutingConfig {
  sites: SiteConfig[];
  mode: "serve" | "dev";
  PROJECT_DOMAIN: string;
  webhookPath: string;
  rootDir: string;
  actionRegistry: ActionRegistry;
  rootConfig: any;
}

/**
 * Sets up routing for all sites based on subdomains and routes.
 * Webhook handling is now done in createServer.ts using the webhook middleware.
 *
 * @param request The incoming request
 * @param context A Map to store request-specific data
 * @param config The routing configuration
 * @returns A Response object
 */
export async function setupSubdomainRouting(
  request: Request,
  context: Map<string, any>,
  config: RoutingConfig
): Promise<Response> {
  const { sites, mode } = config;

  // Get the site from the context (set by siteContext middleware)
  const site = context.get("site") as SiteConfig;

  if (!site) {
    return new Response("Site not found", { status: 404 });
  }

  // Handle the site request
  const response = await handleSiteRequest(request, site, sites.indexOf(site), mode);
  countPageview(site.subdomain, request, response);
  return response;
}

/**
 * Handles a request for a specific site.
 *
 * @param request The incoming request
 * @param site The site configuration
 * @param siteIndex The index of the site in the sites array
 * @param mode The server mode ('serve' or 'dev')
 * @returns A Response object
 */
async function handleSiteRequest(
  request: Request,
  site: SiteConfig,
  siteIndex: number,
  mode: "serve" | "dev"
): Promise<Response> {
  // Check for Bluesky atproto DID request
  const url = new URL(request.url);

  if (url.pathname === "/.well-known/atproto-did" && site.bskyDid) {
    return new Response(site.bskyDid, {
      headers: { "Content-Type": "text/plain" }
    });
  }

  // Handle based on site type
  if (site.type === "static" || site.type === "static-build") {
    const baseDir =
      site.type === "static-build"
        ? resolve(site.path, site.buildDir || "dist")
        : resolve(site.path);

    const safe = resolveSafeStaticPath(baseDir, url.pathname);
    if ("error" in safe) {
      return safe.error;
    }

    const filePath = safe.path;
    const fileObj = Bun.file(filePath);

    if (await fileObj.exists()) {
      return new Response(fileObj);
    }

    // Try index.html if the path is a directory
    const indexPath = join(filePath, "index.html");
    const indexFile = Bun.file(indexPath);

    if (await indexFile.exists()) {
      return new Response(indexFile);
    }

    return new Response("File not found", { status: 404 });
  } else if (site.type === "passthrough") {
    // Use the passthrough handler
    const { createPassthroughHandler } = await import(
      "../handlers/passthroughHandler"
    );
    const handler = createPassthroughHandler(site, mode, siteIndex);
    return handler(request);
  } else if (site.type === "dynamic") {
    try {
      // Resolve entry point with .ts -> .js -> .mjs fallback
      const rawEntry = site.entryPoint || "index";
      const hasExt = /\.(ts|js|mjs)$/.test(rawEntry);
      let entryPath = join(site.path, hasExt ? rawEntry : `${rawEntry}.ts`);

      if (!hasExt && !existsSync(entryPath)) {
        for (const ext of [".js", ".mjs"]) {
          const candidate = join(site.path, `${rawEntry}${ext}`);
          if (existsSync(candidate)) {
            entryPath = candidate;
            break;
          }
        }
      }

      const fileUrl = Bun.pathToFileURL(entryPath).href;
      const siteModule = await import(fileUrl);

      if (typeof siteModule.handleRequest === "function") {
        // New Bun.serve style handler
        return siteModule.handleRequest(request);
      } else if (typeof siteModule.setup === "function") {
        // Legacy Hono style handler - provide compatibility
        return new Response(
          `Dynamic site ${site.subdomain} needs to be updated to use Bun.serve`,
          { status: 500 }
        );
      } else {
        return new Response(
          `Dynamic site ${site.subdomain} does not export handleRequest function`,
          { status: 500 }
        );
      }
    } catch (err) {
      console.error(`Error handling dynamic site ${site.subdomain}:`, err);
      return new Response(
        `Error loading dynamic site: ${
          err instanceof Error ? err.message : String(err)
        }`,
        { status: 500 }
      );
    }
  } else {
    return new Response(`Unknown site type: ${site.type}`, { status: 500 });
  }
}

/**
 * Extract subdomain from the host header for database-backed routing.
 */
function extractSubdomain(host: string, projectDomain: string): string | null {
  const hostNoPort = (host.split(":")[0] || "").toLowerCase();
  const normalizedDomain = projectDomain.toLowerCase();

  if (hostNoPort === normalizedDomain || hostNoPort === "localhost") {
    return null; // Root domain, no subdomain
  }

  const hostLabels = hostNoPort.split(".");
  const domainLabels = normalizedDomain.split(".");

  const isDomainMatch =
    domainLabels.length <= hostLabels.length &&
    domainLabels.every(
      (label, i) =>
        label === hostLabels[hostLabels.length - domainLabels.length + i]
    );

  if (isDomainMatch) {
    const subdomainLabels = hostLabels.slice(
      0,
      hostLabels.length - domainLabels.length
    );
    return subdomainLabels.join(".");
  }

  return null;
}

/**
 * Generate an HTML status page for non-running sites.
 * Building sites get the black hole animation; other statuses get a simple page.
 */
function generateStatusPage(site: Site): Response {
  // Building sites get the black hole animation
  if (site.status === "building") {
    return new Response(renderDeployScreen(site.name, "deploying...", "/__deploy/status"), {
      status: 503,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Retry-After": "10",
      },
    });
  }

  const statusMessages: Record<string, { title: string; message: string }> = {
    stopped: {
      title: "Site Stopped",
      message: "This site is currently stopped. Please contact the site owner to start it.",
    },
    error: {
      title: "Site Error",
      message: "This site encountered an error during deployment. Please contact the site owner.",
    },
    running: {
      title: "Site Running",
      message: "Site is running normally.",
    },
  };

  const { title, message } = statusMessages[site.status] || {
    title: "Unknown Status",
    message: "This site is in an unknown state.",
  };

  const safeName = escapeHtml(site.name);
  const safeStatus = escapeHtml(site.status);

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} - ${safeName}</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      justify-content: center;
      align-items: center;
      min-height: 100vh;
      margin: 0;
      background: #f5f5f5;
      color: #333;
    }
    .container {
      text-align: center;
      padding: 40px;
      background: white;
      border-radius: 8px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.1);
      max-width: 500px;
    }
    h1 { margin-bottom: 16px; color: #666; }
    p { color: #888; line-height: 1.6; }
    .status {
      display: inline-block;
      padding: 4px 12px;
      border-radius: 12px;
      font-size: 14px;
      font-weight: 500;
      margin-bottom: 20px;
    }
    .status-stopped { background: #fef3c7; color: #92400e; }
    .status-error { background: #fee2e2; color: #991b1b; }
  </style>
</head>
<body>
  <div class="container">
    <span class="status status-${safeStatus}">${safeStatus}</span>
    <h1>${title}</h1>
    <p>${message}</p>
  </div>
</body>
</html>`;

  return new Response(html, {
    status: 503,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

/**
 * Serve a resolved database-backed site, enforcing private-site access control,
 * `/__deploy/status`, sleep/wake lifecycle, and request tracking.
 * Shared between subdomain/custom-domain routing and root-domain primary site routing.
 */
export async function serveDatabaseSite(
  server: Server<WsProxyData>,
  request: Request,
  site: Site
): Promise<Response> {
  // Check access for private sites
  if (!checkSiteAccess(request, site.name)) {
    return new Response("Access denied", { status: 403 });
  }

  const url = new URL(request.url);

  // If a private site was accessed with a ?share_token= query parameter on a GET request,
  // set an HttpOnly cookie for this host and redirect to the clean URL so the token isn't
  // leaked via Referer headers or browser history (and subresources/assets keep working).
  if (site.visibility === "private" && request.method === "GET") {
    const shareToken = url.searchParams.get("share_token");
    if (shareToken) {
      url.searchParams.delete("share_token");
      const cleanUrl = url.pathname + (url.search ? url.search : "");
      const isHttps =
        url.protocol === "https:" ||
        request.headers.get("x-forwarded-proto") === "https";
      const cookieParts = [
        `deploy_share=${encodeURIComponent(shareToken)}`,
        "HttpOnly",
        "Path=/",
        "SameSite=Lax",
        "Max-Age=86400",
      ];
      if (isHttps) {
        cookieParts.push("Secure");
      }
      return new Response(null, {
        status: 302,
        headers: {
          Location: cleanUrl || "/",
          "Set-Cookie": cookieParts.join("; "),
          "Cache-Control": "no-store",
        },
      });
    }
  }

  // Reserved status endpoint polled by the deploy screen. Must come before
  // proxying so it answers on the site's own subdomain in every state.
  if (url.pathname === "/__deploy/status") {
    return Response.json({ status: site.status });
  }

  // Handle based on site status
  // Proxy to container if running, or building (for blue-green deployment where old container still serves)
  if ((site.status === "running" || site.status === "building") && site.port) {
    // Track last request time for sleep scheduling
    if (site.status === "running") {
      throttledUpdateLastRequest(site.id);
    }
    // Proxy to the running container
    const response = await proxyRequest(request, site.port, server);
    countPageview(site.name, request, response);
    return response;
  }

  // Wake sleeping sites — fire and forget, show wake screen with polling
  if (site.status === "sleeping") {
    wakeSite(site.id).catch(() => {});
    return new Response(renderDeployScreen(site.name, "waking up...", "/__deploy/status"), {
      status: 503,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Retry-After": "5",
      },
    });
  }

  // Show status page for non-running sites
  return generateStatusPage(site);
}

/**
 * Handle requests using database-backed site lookup.
 * This is the main entry point for subdomain routing with containerized sites.
 */
export async function handleSubdomainRequest(
  server: Server<WsProxyData>,
  request: Request,
  projectDomain: string
): Promise<Response | null> {
  const host = request.headers.get("host") || "";
  const hostNoPort = (host.split(":")[0] || "").toLowerCase();
  const normalizedDomain = projectDomain.toLowerCase();

  // First, check if this is a custom domain for a DB-backed site.
  // Custom domains don't match the subdomain pattern, so we look them up
  // explicitly before falling through to subdomain extraction.
  let site = null;

  if (hostNoPort && hostNoPort !== normalizedDomain && hostNoPort !== "localhost") {
    // Check if any DB site has this host among its custom_domains
    const customSite = findSiteForHost(siteModel.findAll(), hostNoPort);
    if (customSite) {
      site = customSite;
    }
  }

  if (!site) {
    const subdomain = extractSubdomain(host, normalizedDomain) || "";

    if (!subdomain) {
      return null;
    }

    // Look up site in database by name (subdomain)
    site = siteModel.findByName(subdomain);
  }

  // No DB site owns this host. Returning null (rather than a 404 Response) lets
  // the caller fall back to filesystem sites without mistaking a site's own 404
  // for "no such site".
  if (!site) {
    return null;
  }

  return serveDatabaseSite(server, request, site);
}
