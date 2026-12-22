import type { SiteConfig } from "@keithk/deploy-core";
import { discoverSites } from "./discoverSites";
import {
  logger,
  errorHandler,
  siteContext,
  webhookMiddleware
} from "./middleware";
import {
  setupSubdomainRouting,
  handleSubdomainRequest,
  serveDatabaseSite,
  resolveSafeStaticPath,
} from "./routing";
import type { Server } from "bun";
import {
  actionRegistry,
  discoverActions,
  loadRootConfig,
  actionScheduler,
  initializeActionSystem,
  executeHook,
  routeManager
} from "./actions";
import {
  debug,
  info,
  warn,
  setLogLevel,
  LogLevel,
  settingsModel,
  siteModel,
  deploymentModel,
  sessionModel,
  shareLinkModel,
  logModel,
  Database,
  siteHasDomain,
  domainMatches,
} from "@keithk/deploy-core";
import { spawn } from "bun";
import { processManager } from "./utils/process-manager";
import { isReservedHost } from "./utils/reserved-hosts";
import { handleApiRequest } from "./api/handlers";
import { handleAutodeployWebhook } from "./api/autodeploy-webhook";
import { isPasswordConfigured } from "./api/auth";
import { startSiteContainer, getPrimaryContainerName } from "./services/site-ops";
import { validateSession, getSessionFromRequest } from "./middleware/auth";
import { createWebSocketHandlers } from "./utils/proxy";
import { join, dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { renderDeployScreen } from "./pages/deploy-screen";
import { startSleepMonitor, stopSleepMonitor } from "./services/sleep-monitor";
import { startMetricsPoller, stopMetricsPoller } from "./services/metrics-poller";

/**
 * Resolve the active project domain dynamically from the DB setting first,
 * falling back to PROJECT_DOMAIN env var and then the local default.
 */
function getProjectDomain(): string {
  return (settingsModel.get("domain") || process.env.PROJECT_DOMAIN || "dev.flexi").toLowerCase();
}

/**
 * True when the request arrived directly from loopback without an X-Forwarded-For hop
 * (e.g. Caddy on-demand TLS check or local systemd/rolling-deploy health probe).
 */
function isDirectLoopbackRequest(request: Request, server: Server<unknown>): boolean {
  if (request.headers.get("x-forwarded-for")) {
    return false;
  }
  const addr = server.requestIP(request)?.address || "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/**
 * Gets the admin dashboard directory path
 */
function getAdminDir(): string {
  // Look for the built admin panel in dist/ directory
  const possiblePaths = [
    join(process.cwd(), "packages/admin/dist"),
    join(dirname(fileURLToPath(import.meta.url)), "../../admin/dist"),
    join(dirname(fileURLToPath(import.meta.url)), "../../../admin/dist"),
    // Fallback to non-dist paths for development
    join(process.cwd(), "packages/admin"),
    join(dirname(fileURLToPath(import.meta.url)), "../../admin"),
    join(dirname(fileURLToPath(import.meta.url)), "../../../admin"),
  ];

  for (const p of possiblePaths) {
    if (Bun.file(join(p, "index.html")).size > 0) {
      return p;
    }
  }

  // Fallback to first path
  return possiblePaths[0];
}

/**
 * Serves files from the admin dashboard
 */
async function serveAdminFile(pathname: string): Promise<Response | null> {
  const adminDir = resolve(getAdminDir());

  let filePath: string;
  if (pathname === "/" || pathname === "") {
    filePath = join(adminDir, "index.html");
  } else {
    const safe = resolveSafeStaticPath(adminDir, pathname);
    if ("error" in safe) {
      return safe.error;
    }
    filePath = safe.path;
  }

  const file = Bun.file(filePath);

  if (await file.exists()) {
    const contentType = getContentType(filePath);
    return new Response(file, {
      headers: { "Content-Type": contentType }
    });
  }

  return null;
}

/**
 * Gets content type based on file extension
 */
function getContentType(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase();
  const types: Record<string, string> = {
    html: "text/html",
    css: "text/css",
    js: "application/javascript",
    json: "application/json",
    svg: "image/svg+xml",
    png: "image/png",
    ico: "image/x-icon",
    woff: "font/woff",
    woff2: "font/woff2",
    ttf: "font/ttf"
  };
  return types[ext || ""] || "application/octet-stream";
}

/**
 * Checks if a request is for the root domain (no subdomain)
 */
function isRootDomain(host: string, projectDomain: string): boolean {
  const hostNoPort = (host.split(":")[0] || "").toLowerCase();
  const normalizedDomain = projectDomain.toLowerCase();
  return (
    hostNoPort === normalizedDomain ||
    hostNoPort === `www.${normalizedDomain}` ||
    hostNoPort === "localhost"
  );
}

/**
 * Checks if a request is for the admin subdomain
 */
function isAdminSubdomain(host: string, projectDomain: string): boolean {
  const hostNoPort = (host.split(":")[0] || "").toLowerCase();
  return hostNoPort === `admin.${projectDomain.toLowerCase()}`;
}

/**
 * Shared styles for login and setup pages, matching the admin dashboard theme.
 */
function authPageStyles(): string {
  return `
    <style>
      :root {
        --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        --font-mono: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
      }
      :root, [data-theme="light"] {
        color-scheme: light;
        --bg: oklch(97.2% 0.003 265);
        --surface: oklch(100% 0 0);
        --border: oklch(89.5% 0.006 265);
        --text: oklch(20% 0.014 265);
        --muted: oklch(50% 0.010 265);
        --accent: oklch(55% 0.22 352);
        --accent-hover: oklch(49% 0.22 352);
        --error: oklch(54% 0.20 25);
        --error-bg: oklch(54% 0.20 25 / 0.10);
        --shadow: 0 8px 24px oklch(20% 0.01 265 / 0.08);
      }
      [data-theme="dark"] {
        color-scheme: dark;
        --bg: oklch(15.5% 0.008 265);
        --surface: oklch(19.5% 0.009 265);
        --border: oklch(28.5% 0.011 265);
        --text: oklch(93% 0.005 265);
        --muted: oklch(63% 0.010 265);
        --accent: oklch(66% 0.21 352);
        --accent-hover: oklch(71% 0.20 352);
        --error: oklch(67% 0.19 22);
        --error-bg: oklch(67% 0.19 22 / 0.14);
        --shadow: 0 12px 32px oklch(5% 0.01 265 / 0.45);
      }
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body { font-family: var(--font-sans); background: var(--bg); color: var(--text); display: flex; justify-content: center; align-items: center; min-height: 100vh; -webkit-font-smoothing: antialiased; }
      .auth-container { width: 100%; max-width: 380px; padding: 24px; }
      .auth-brand { display: flex; align-items: center; justify-content: center; gap: 10px; margin-bottom: 24px; }
      .auth-brand svg { width: 28px; height: 28px; border-radius: 6px; }
      .auth-brand-name { font-size: 19px; font-weight: 700; letter-spacing: -0.025em; }
      .auth-card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 24px; box-shadow: var(--shadow); }
      .auth-card h2 { font-size: 16px; font-weight: 600; margin-bottom: 4px; letter-spacing: -0.01em; }
      .auth-card p { font-size: 13px; color: var(--muted); margin-bottom: 20px; }
      label { display: block; font-size: 13px; font-weight: 500; margin-bottom: 6px; }
      input[type="password"] { width: 100%; height: 38px; padding: 0 12px; font-family: var(--font-mono); font-size: 14px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; color: var(--text); outline: none; transition: border-color 140ms ease; }
      input[type="password"]:focus { border-color: var(--accent); background: var(--surface); }
      .field { margin-bottom: 16px; }
      .btn-primary { width: 100%; height: 38px; font-family: var(--font-sans); font-size: 13px; font-weight: 600; background: var(--accent); color: #ffffff; border: none; border-radius: 6px; cursor: pointer; transition: background 140ms ease; }
      .btn-primary:hover { background: var(--accent-hover); }
      .btn-primary:disabled { opacity: 0.5; cursor: not-allowed; }
      .error { color: var(--error); background: var(--error-bg); border: 1px solid color-mix(in oklch, var(--error) 35%, transparent); border-radius: 6px; padding: 8px 10px; font-size: 12.5px; margin-bottom: 14px; display: none; }
      .error.visible { display: block; }
    </style>`;
}

/**
 * Render the login page HTML.
 */
function renderLoginPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sign in · deploy</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
  ${authPageStyles()}
  <script>
    (function() {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      const stored = localStorage.getItem('theme');
      const theme = stored === 'dark' || stored === 'light' ? stored : (prefersDark ? 'dark' : 'light');
      document.documentElement.setAttribute('data-theme', theme);
    })();
  </script>
</head>
<body>
  <div class="auth-container">
    <div class="auth-brand">
      <svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#171316"/><path fill="#e84488" fill-rule="evenodd" d="M7 14h4v-4h7V5h5v22H7V14Zm4 3v6h7v-6h-7Z"/><path fill="#45d7e8" d="M23 5h4v4h-4z"/></svg>
      <span class="auth-brand-name">deploy</span>
    </div>
    <div class="auth-card">
      <h2>Sign in</h2>
      <p>Enter your password to access the dashboard.</p>
      <div class="error" id="error"></div>
      <form id="login-form">
        <div class="field">
          <label for="password">Password</label>
          <input type="password" id="password" name="password" required autofocus>
        </div>
        <button type="submit" class="btn-primary" id="submit-btn">Sign in</button>
      </form>
    </div>
  </div>
  <script>
    document.getElementById('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('submit-btn');
      const err = document.getElementById('error');
      const password = document.getElementById('password').value;
      btn.disabled = true;
      btn.textContent = 'Signing in...';
      err.classList.remove('visible');
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password }),
          credentials: 'include'
        });
        if (res.ok) {
          window.location.href = '/';
        } else {
          const data = await res.json();
          err.textContent = data.error || 'Login failed';
          err.classList.add('visible');
        }
      } catch {
        err.textContent = 'Connection error. Try again.';
        err.classList.add('visible');
      }
      btn.disabled = false;
      btn.textContent = 'Sign in';
    });
  </script>
</body>
</html>`;
}

/**
 * Render the initial setup page HTML (first-time password creation).
 */
function renderSetupPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Setup · deploy</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
  ${authPageStyles()}
  <script>
    (function() {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      const stored = localStorage.getItem('theme');
      const theme = stored === 'dark' || stored === 'light' ? stored : (prefersDark ? 'dark' : 'light');
      document.documentElement.setAttribute('data-theme', theme);
    })();
  </script>
</head>
<body>
  <div class="auth-container">
    <div class="auth-brand">
      <svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#171316"/><path fill="#e84488" fill-rule="evenodd" d="M7 14h4v-4h7V5h5v22H7V14Zm4 3v6h7v-6h-7Z"/><path fill="#45d7e8" d="M23 5h4v4h-4z"/></svg>
      <span class="auth-brand-name">deploy</span>
    </div>
    <div class="auth-card">
      <h2>Welcome to Deploy</h2>
      <p>Create a password to secure your dashboard.</p>
      <div class="error" id="error"></div>
      <form id="setup-form">
        <div class="field">
          <label for="password">Password</label>
          <input type="password" id="password" name="password" required autofocus minlength="8" placeholder="At least 8 characters">
        </div>
        <div class="field">
          <label for="confirm">Confirm password</label>
          <input type="password" id="confirm" name="confirm" required minlength="8">
        </div>
        <button type="submit" class="btn-primary" id="submit-btn">Set password</button>
      </form>
    </div>
  </div>
  <script>
    document.getElementById('setup-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('submit-btn');
      const err = document.getElementById('error');
      const password = document.getElementById('password').value;
      const confirm = document.getElementById('confirm').value;
      err.classList.remove('visible');
      if (password !== confirm) {
        err.textContent = 'Passwords do not match.';
        err.classList.add('visible');
        return;
      }
      if (password.length < 8) {
        err.textContent = 'Password must be at least 8 characters.';
        err.classList.add('visible');
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Setting up...';
      try {
        const res = await fetch('/api/auth/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password }),
          credentials: 'include'
        });
        if (res.ok) {
          window.location.href = '/';
        } else {
          const data = await res.json();
          err.textContent = data.error || 'Setup failed';
          err.classList.add('visible');
        }
      } catch {
        err.textContent = 'Connection error. Try again.';
        err.classList.add('visible');
      }
      btn.disabled = false;
      btn.textContent = 'Set password';
    });
  </script>
</body>
</html>`;
}

/**
 * Handles domain validation for on-demand TLS
 * This endpoint is called by Caddy to validate whether a domain should receive a certificate
 */
async function handleDomainValidation(request: Request, sites: SiteConfig[]): Promise<Response> {
  try {
    const url = new URL(request.url);
    const rawDomain = url.searchParams.get('domain');
    const domain = rawDomain?.trim().toLowerCase();

    if (!domain) {
      return new Response('Domain parameter required', { status: 400 });
    }

    debug(`Validating domain for on-demand TLS: ${domain}`);

    const projectDomain = getProjectDomain();

    // Control-plane hosts have no site record of their own
    if (isReservedHost(domain, projectDomain)) {
      info(`Domain validation approved: ${domain} (reserved)`);
      return new Response('Domain validated', { status: 200 });
    }

    // Check if domain is configured in any filesystem site
    const isFilesystemSite = sites.some(site => {
      // Check if it matches a custom domain
      if (site.customDomain && domainMatches(site.customDomain, domain)) {
        return true;
      }

      // Check if it matches a subdomain pattern
      const subdomain = (site.subdomain || site.route.replace(/^\//, '')).toLowerCase();
      if (domain === `${subdomain}.${projectDomain}`) {
        return true;
      }

      return false;
    });

    // Also check database-backed sites
    const dbSites = siteModel.findAll();
    const isDbSite = dbSites.some(site => {
      // Check custom domains
      if (siteHasDomain(site, domain)) {
        return true;
      }
      // Check subdomain pattern
      return domain === `${site.name.toLowerCase()}.${projectDomain}`;
    });

    if (isFilesystemSite || isDbSite) {
      info(`Domain validation approved: ${domain}`);
      return new Response('Domain validated', { status: 200 });
    } else {
      info(`Domain validation rejected: ${domain}`);
      return new Response('Domain not configured', { status: 403 });
    }
  } catch (error) {
    debug(`Domain validation error: ${error}`);
    return new Response('Validation error', { status: 500 });
  }
}

/**
 * Check and restart containers marked as running in the database.
 * Runs asynchronously after HTTP startup so a slow Docker daemon cannot block boot.
 */
async function recoverRunningContainers(): Promise<void> {
  const dbSites = siteModel.findAll();
  for (const site of dbSites) {
    if (site.status === "running" && site.container_id) {
      try {
        const containerName = await getPrimaryContainerName(site);
        const checkProc = spawn(["docker", "inspect", "-f", "{{.State.Running}}", containerName], {
          stdout: "pipe",
          stderr: "pipe"
        });
        const [output] = await Promise.all([
          new Response(checkProc.stdout).text(),
          new Response(checkProc.stderr).text(),
          checkProc.exited,
        ]);

        if (output.trim() !== "true") {
          info(`Restarting container for ${site.name} (${containerName})...`);
          await startSiteContainer(site);
          info(`Container ${containerName} restarted successfully`);
        }
      } catch (err) {
        warn(`Error checking/restarting container for ${site.name}: ${err}`);
      }
    }
  }
}

/**
 * Clean up expired sessions/share links and prune old logs/deployments.
 */
function runDatabaseMaintenance(): void {
  try {
    sessionModel.deleteExpired();
    shareLinkModel.deleteExpired();
    const sites = siteModel.findAll();
    for (const site of sites) {
      logModel.pruneOldLogs(site.id, 1000);
      deploymentModel.pruneOld(site.id, 50);
    }
  } catch (err) {
    warn(`Database maintenance error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Creates and starts the main server, mounting all detected sites.
 * Returns the running Bun server instance.
 */
export async function createServer({
  mode = "serve",
  rootDir,
  port = parseInt(process.env.PORT || "3000", 10),
  logLevel
}: {
  mode?: "serve" | "dev";
  rootDir?: string;
  port?: number;
  logLevel?: LogLevel;
} = {}): Promise<Server<unknown>> {
  if (logLevel !== undefined) {
    setLogLevel(logLevel);
  }
  // Ensure rootDir is always set and absolute
  const resolvedRootDir = rootDir
    ? require("path").isAbsolute(rootDir)
      ? rootDir
      : require("path").resolve(process.cwd(), rootDir)
    : process.env.ROOT_DIR
    ? require("path").resolve(process.env.ROOT_DIR)
    : require("path").resolve(process.cwd(), "../../../../sites");

  debug(`Using root directory: ${resolvedRootDir}`);

  // Run database migrations on startup and clean up any interrupted deployments
  const db = Database.getInstance();
  await db.runMigrations();
  const staleCount = deploymentModel.markStaleAsFailed("Server restarted during deployment");
  if (staleCount > 0) {
    info(`Marked ${staleCount} stale in-progress deployment(s) as failed on startup`);
  }

  const actionContext: import("@keithk/deploy-core").ActionContext = {
    rootDir: resolvedRootDir,
    mode,
    sites: [] // Will be populated after site discovery
  };

  // Execute server:before-start hook
  await executeHook("server:before-start", actionContext);

  // Discover sites
  const sites = await discoverSites(resolvedRootDir, mode);
  debug(
    "Discovered sites:",
    sites.map((s: SiteConfig) => ({
      subdomain: s.subdomain,
      route: s.route,
      path: s.path
    }))
  );

  // Update action context with sites
  actionContext.sites = sites;

  // Load root configuration
  const rootConfig = await loadRootConfig();

  // Initialize action system
  initializeActionSystem(rootConfig);

  // Discover and register site-specific actions
  const actions = await discoverActions(resolvedRootDir, sites);
  for (const action of actions) {
    actionRegistry.register(action);
  }

  // Set up action scheduler for scheduled actions
  const scheduledActions = actionRegistry.getByType("scheduled");
  for (const action of scheduledActions) {
    if (action.config?.schedule) {
      actionScheduler.scheduleAction(
        action,
        action.config.schedule,
        actionContext
      );
    }
  }

  // Get the webhook path from config
  const webhookPath = rootConfig.actions?.webhookPath || "/webhook";

  // Start the server with Bun.serve
  const server = Bun.serve({
    port,
    // Bun's 10s default closes slow proxied requests (long polls, waking sites)
    // mid-flight; Caddy sees the EOF as an upstream failure. 255s is Bun's max.
    idleTimeout: 255,
    // Add websocket property to satisfy TypeScript
    websocket: createWebSocketHandlers(),
    fetch: async (request, server) => {
      const context = new Map();

      // Apply logger middleware
      const loggerStart = logger.logRequest(request);

      try {
        const url = new URL(request.url);
        const host = request.headers.get("host") || "";
        const projectDomain = getProjectDomain();
        const isLoopback = isDirectLoopbackRequest(request, server);
        const isAdminHost = isAdminSubdomain(host, projectDomain);

        // Handle domain validation for Caddy on-demand TLS (loopback-only so external
        // callers cannot enumerate private sites/subdomains).
        if (url.pathname === '/api/validate-domain') {
          if (!isLoopback) {
            const forbidden = new Response('Forbidden', { status: 403 });
            logger.logResponse(request, forbidden, loggerStart);
            return forbidden;
          }
          const response = await handleDomainValidation(request, sites);
          logger.logResponse(request, response, loggerStart);
          return response;
        }

        // Handle health check endpoint on loopback or admin host only so deployed sites
        // can serve their own /health routes without being shadowed.
        if (url.pathname === '/health' && (isLoopback || isAdminHost)) {
          const response = new Response('OK', { status: 200 });
          logger.logResponse(request, response, loggerStart);
          return response;
        }

        // Handle API requests (only for admin subdomain, not deployed sites)
        if (isAdminHost && url.pathname.startsWith('/api/')) {
          const apiContext = {
            sites,
            rootDir: resolvedRootDir,
            mode
          };
          const apiResponse = await handleApiRequest(request, apiContext);
          const finalApiResponse =
            apiResponse ||
            Response.json({ error: "Not found" }, { status: 404 });
          logger.logResponse(request, finalApiResponse, loggerStart);
          return finalApiResponse;
        }

        // Handle autodeploy webhook on admin host (so site subdomains can use /webhook/github too)
        if (isAdminHost) {
          const autodeployResponse = await handleAutodeployWebhook(request);
          if (autodeployResponse) {
            logger.logResponse(request, autodeployResponse, loggerStart);
            return autodeployResponse;
          }
        }

        // Check if this is an action route (on admin host or root host)
        if (isAdminHost || isRootDomain(host, projectDomain)) {
          const actionResponse = await routeManager.handleRequest(
            request,
            actionContext
          );
          if (actionResponse) {
            logger.logResponse(request, actionResponse, loggerStart);
            return actionResponse;
          }
        }

        // Check if this is a webhook request (legacy support, admin/root host only)
        if (
          (isAdminHost || isRootDomain(host, projectDomain)) &&
          url.pathname.startsWith(webhookPath) &&
          rootConfig.actions?.enabled
        ) {
          const webhookHandler = webhookMiddleware(
            actionRegistry,
            actionContext
          );
          const response = await errorHandler.wrap(webhookHandler)(request);
          logger.logResponse(request, response, loggerStart);
          return response;
        }

        // Serve admin dashboard for admin subdomain
        if (isAdminHost) {
          // Check authentication before serving the dashboard
          const sessionToken = getSessionFromRequest(request);
          const isAuthenticated = validateSession(sessionToken);

          if (!isAuthenticated) {
            // Unauthenticated: serve login or setup page
            if (!isPasswordConfigured()) {
              const response = new Response(renderSetupPage(), {
                headers: { "Content-Type": "text/html; charset=utf-8" }
              });
              logger.logResponse(request, response, loggerStart);
              return response;
            }
            const response = new Response(renderLoginPage(), {
              headers: { "Content-Type": "text/html; charset=utf-8" }
            });
            logger.logResponse(request, response, loggerStart);
            return response;
          }

          // Serve deploy screen preview at /deploy-screen
          if (url.pathname === '/deploy-screen') {
            const response = new Response(renderDeployScreen('my-app', 'deploying...'), {
              headers: { "Content-Type": "text/html; charset=utf-8" }
            });
            logger.logResponse(request, response, loggerStart);
            return response;
          }

          // Authenticated: serve the SPA
          let adminResponse = await serveAdminFile(url.pathname);

          // SPA fallback: if file not found, serve index.html for client-side routing
          if (!adminResponse && !url.pathname.includes('.')) {
            adminResponse = await serveAdminFile('/');
          }

          if (adminResponse) {
            logger.logResponse(request, adminResponse, loggerStart);
            return adminResponse;
          }
        }

        // For root domain, check for primary site setting
        if (isRootDomain(host, projectDomain)) {
          const primarySiteId = settingsModel.get("primary_site");
          if (primarySiteId) {
            const primarySite = siteModel.findById(primarySiteId);
            if (primarySite) {
              const response = await serveDatabaseSite(server as any, request, primarySite);
              logger.logResponse(request, response, loggerStart);
              return response;
            }
          }

          // No primary site set - show a simple page directing to admin
          const noPrimarySiteHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>No Primary Site</title>
  <style>
    body { font-family: system-ui, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #f5f5f5; }
    .container { text-align: center; padding: 40px; background: white; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
    h1 { color: #333; margin-bottom: 16px; }
    p { color: #666; margin-bottom: 24px; }
    a { color: #0066cc; text-decoration: none; font-weight: 500; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="container">
    <h1>No Primary Site Set</h1>
    <p>Configure a primary site in the admin panel to serve it here.</p>
    <a href="https://admin.${projectDomain}/settings">Go to Admin Settings</a>
  </div>
</body>
</html>`;
          const response = new Response(noPrimarySiteHtml, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" }
          });
          logger.logResponse(request, response, loggerStart);
          return response;
        }

        // Execute route:before-handle hook
        await executeHook("route:before-handle", {
          ...actionContext,
          request
        });

        // Try database-backed containerized sites FIRST
        // This gives containerized deployments priority over filesystem sites
        const dbResponse = await handleSubdomainRequest(server as any, request, projectDomain);
        if (dbResponse) {
          logger.logResponse(request, dbResponse, loggerStart);
          return dbResponse;
        }

        // Fall back to filesystem-based sites
        const siteContextHandler = siteContext(sites, projectDomain);
        const siteOrResponse = await siteContextHandler(request, context);

        // If the site context middleware returned a Response (site not found),
        // return the 404
        if (siteOrResponse instanceof Response) {
          logger.logResponse(request, siteOrResponse, loggerStart);
          return siteOrResponse;
        }

        // Handle the request using our routing system with error handling
        const routingConfig = {
          sites,
          mode,
          PROJECT_DOMAIN: projectDomain,
          webhookPath,
          rootDir: resolvedRootDir,
          actionRegistry,
          rootConfig
        };
        const routingHandler = async (req: Request) =>
          setupSubdomainRouting(req, context, routingConfig);

        const response = await errorHandler.wrap(routingHandler)(request);

        // Execute route:after-handle hook
        await executeHook("route:after-handle", {
          ...actionContext,
          request,
          response
        });

        // Complete logger middleware
        logger.logResponse(request, response, loggerStart);

        return response;
      } catch (error) {
        const errorResponse = new Response(
          JSON.stringify({
            error: "Internal Server Error",
            message: error instanceof Error ? error.message : String(error)
          }),
          {
            status: 500,
            headers: {
              "Content-Type": "application/json"
            }
          }
        );

        // Complete logger middleware
        logger.logResponse(request, errorResponse, loggerStart);
        return errorResponse;
      }
    }
  });

  info(
    `Server running at http://localhost:${server.port} in ${mode} mode, domain: ${getProjectDomain()}`
  );

  // Execute server:after-start hook
  await executeHook("server:after-start", actionContext);

  // Recover containers asynchronously so a slow Docker daemon never stalls server startup
  recoverRunningContainers().catch((err) => {
    warn(`Background container recovery failed: ${err}`);
  });

  // Start sleep monitor for idle site detection
  startSleepMonitor();

  // Start container metrics poller
  startMetricsPoller();

  // Run periodic database maintenance (expired sessions, share links, old logs/deployments)
  runDatabaseMaintenance();
  const maintenanceTimer = setInterval(runDatabaseMaintenance, 60 * 60 * 1000);

  // Set up idempotent graceful shutdown
  let shuttingDown = false;
  const handleShutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    info("Shutting down server and all managed processes...");

    clearInterval(maintenanceTimer);

    // Stop background services and scheduled actions
    stopSleepMonitor();
    stopMetricsPoller();
    actionScheduler.stopAllScheduledActions();

    // Stop accepting new HTTP connections
    try {
      server.stop();
    } catch (err) {
      warn(`Error stopping HTTP server: ${err}`);
    }

    // Execute server:before-stop hook
    try {
      await executeHook("server:before-stop", actionContext);
    } catch (err) {
      warn(`Error in server:before-stop hook: ${err}`);
    }

    // Shutdown all managed processes
    await processManager.shutdownAll();

    // Close SQLite database cleanly (flushes WAL)
    try {
      db.close();
    } catch (err) {
      warn(`Error closing database: ${err}`);
    }

    // Exit the process
    process.exit(0);
  };

  // Register shutdown handlers
  process.on("SIGINT", handleShutdown);
  process.on("SIGTERM", handleShutdown);
  process.on("SIGHUP", handleShutdown);

  return server;
}
