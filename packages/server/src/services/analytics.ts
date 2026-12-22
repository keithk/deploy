// ABOUTME: Connects sites to the Umami instance that Deploy hosts as one of its own sites.
// ABOUTME: Registers sites with Umami, adds the tracker to their HTML, and relays what it collects.

import { decrypt, encrypt, parseCustomDomains, settingsModel, siteModel } from "@keithk/deploy-core";
import type { Site } from "@keithk/deploy-core";
import { proxyRequest } from "../utils/proxy";

const SITE_SETTING = "analytics_site";
const USERNAME_SETTING = "analytics_username";
const PASSWORD_SETTING = "analytics_password";

const UMAMI_TIMEOUT_MS = 10_000;

/**
 * Paths served on every tracked site's own domain, mapped to Umami's. The
 * tracker posts to `api/send` relative to wherever its script was loaded from.
 */
const TRACKER_SCRIPT_PATH = "/__deploy/stats.js";
const TRACKER_ROUTES: Record<string, { method: string; umamiPath: string }> = {
  [TRACKER_SCRIPT_PATH]: { method: "GET", umamiPath: "/script.js" },
  "/__deploy/api/send": { method: "POST", umamiPath: "/api/send" },
};

/** The site running Umami, or null if none is connected (or it was deleted). */
export function getAnalyticsSite(): Site | null {
  const id = settingsModel.get(SITE_SETTING);
  return id ? siteModel.findById(id) : null;
}

/** The port Umami is listening on, or null while it is not running. */
function umamiPort(umami: Site): number | null {
  const serving = umami.status === "running" || umami.status === "building";
  return serving ? umami.port : null;
}

/** The hostname visitors use for a site: its first exact custom domain, else its subdomain. */
function siteHostname(site: Site): string {
  const custom = parseCustomDomains(site).find((domain) => !domain.startsWith("*."));
  if (custom) return custom;
  const domain = settingsModel.get("domain") || process.env.PROJECT_DOMAIN || "localhost";
  return `${site.name}.${domain}`;
}

/** Link to a site's Umami dashboard, or null if no Umami is connected. */
export function analyticsDashboardUrl(site: Site): string | null {
  const umami = getAnalyticsSite();
  return umami ? `https://${siteHostname(umami)}/websites/${site.id}` : null;
}

async function callUmami(
  umami: Site,
  path: string,
  options: { token?: string; body?: unknown } = {}
): Promise<{ ok: boolean; status: number; data: any }> {
  const port = umamiPort(umami);
  if (!port) {
    throw new Error(`The analytics site "${umami.name}" isn't running. Start it and try again.`);
  }
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  const response = await fetch(`http://localhost:${port}${path}`, {
    method: options.body === undefined ? "GET" : "POST",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(UMAMI_TIMEOUT_MS),
  });
  const data = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, data };
}

async function logIn(umami: Site, username: string, password: string): Promise<string> {
  const { ok, status, data } = await callUmami(umami, "/api/auth/login", {
    body: { username, password },
  });
  if (status === 401) {
    throw new Error("Umami rejected that username and password.");
  }
  if (data?.requiresTwoFactor) {
    throw new Error("That Umami user has two-factor login on. Use one without it.");
  }
  if (!ok || !data?.token) {
    throw new Error(`"${umami.name}" didn't answer like Umami (HTTP ${status}).`);
  }
  if (data.user?.passwordChangeRequired) {
    throw new Error("Umami still has its default password. Change it there first, then connect.");
  }
  return data.token;
}

/** Remember which site runs Umami and how to log in to it, after checking that the login works. */
export async function connectAnalytics(
  siteId: string,
  username: string,
  password: string
): Promise<void> {
  const umami = siteModel.findById(siteId);
  if (!umami) throw new Error("That site doesn't exist.");
  if (umami.sleep_enabled) {
    throw new Error(`Turn off sleep for "${umami.name}" first. Visits aren't counted while it sleeps.`);
  }
  await logIn(umami, username, password);

  settingsModel.set(SITE_SETTING, umami.id);
  settingsModel.set(USERNAME_SETTING, username);
  settingsModel.set(PASSWORD_SETTING, encrypt(password));
}

/** Forget the connected Umami. Its data is untouched. */
export function disconnectAnalytics(): void {
  settingsModel.delete(SITE_SETTING);
  settingsModel.delete(USERNAME_SETTING);
  settingsModel.delete(PASSWORD_SETTING);
}

/**
 * Register a site with Umami and start tracking it. The Umami website shares
 * the site's ID, so turning analytics off and on again keeps its history.
 */
export async function enableAnalytics(site: Site): Promise<void> {
  const umami = getAnalyticsSite();
  const username = settingsModel.get(USERNAME_SETTING);
  const password = settingsModel.get(PASSWORD_SETTING);
  if (!umami || !username || !password) {
    throw new Error("No analytics server is connected. Add one in Settings first.");
  }

  const token = await logIn(umami, username, decrypt(password));
  const existing = await callUmami(umami, `/api/websites/${site.id}`, { token });
  if (!existing.ok || !existing.data) {
    const created = await callUmami(umami, "/api/websites", {
      token,
      body: { id: site.id, name: site.name, domain: siteHostname(site) },
    });
    if (!created.ok) {
      const reason = created.data?.error?.message ?? `HTTP ${created.status}`;
      throw new Error(`Umami couldn't add this site: ${reason}`);
    }
  }

  siteModel.update(site.id, { analytics_enabled: true });
}

/** Stop tracking a site. What Umami already collected stays there. */
export function disableAnalytics(site: Site): void {
  siteModel.update(site.id, { analytics_enabled: false });
}

/**
 * Answer the tracker's requests on a tracked site's own domain by relaying them
 * to Umami. Returns null for every other request.
 */
export async function handleTrackerRequest(request: Request, site: Site): Promise<Response | null> {
  if (!site.analytics_enabled) return null;
  const url = new URL(request.url);
  const route = TRACKER_ROUTES[url.pathname];
  if (!route || request.method !== route.method) return null;

  const umami = getAnalyticsSite();
  const port = umami && umamiPort(umami);
  if (!port) return new Response(null, { status: 503 });

  // The visitor's credentials for the tracked site are none of Umami's business.
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  headers.delete("authorization");

  return proxyRequest(
    new Request(new URL(route.umamiPath, url), {
      method: request.method,
      headers,
      body: request.body,
      signal: request.signal,
    }),
    port
  );
}

/** Add the tracker to a tracked site's HTML pages. Other responses pass through untouched. */
export function addTracker(request: Request, response: Response, site: Site): Response {
  if (!site.analytics_enabled || request.method !== "GET" || response.status !== 200) {
    return response;
  }
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "text/html") return response;

  // Private sites check a cookie on every request, which the tracker omits by default.
  const tag = `<script defer src="${TRACKER_SCRIPT_PATH}" data-website-id="${site.id}" data-fetch-credentials="same-origin"></script>`;
  return new HTMLRewriter()
    .on("head", {
      element(head) {
        head.append(tag, { html: true });
      },
    })
    .transform(response);
}
