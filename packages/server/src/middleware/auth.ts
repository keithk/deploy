// ABOUTME: Authentication middleware for dashboard requests.
// ABOUTME: Handles session validation, site access control, and cookie management.

import {
  apiTokenModel,
  sessionModel,
  siteModel,
  shareLinkModel,
} from "@keithk/deploy-core";

function getCookie(request: Request, name: string): string | null {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) {
    return null;
  }
  const cookies = cookieHeader.split(";");
  for (const raw of cookies) {
    const trimmed = raw.trim();
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const cookieName = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (cookieName === name && value) {
      return value;
    }
  }
  return null;
}

function getBearerToken(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (!authHeader) {
    return null;
  }
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

/**
 * Extract session token from cookie, Authorization Bearer header, or query parameter.
 * Prefers cookie and Authorization header over query param.
 */
export function getSessionFromRequest(request: Request): string | null {
  const cookieToken = getCookie(request, "session");
  if (cookieToken) {
    return cookieToken;
  }

  const bearerToken = getBearerToken(request);
  if (bearerToken) {
    return bearerToken;
  }

  // Fall back to query parameter for legacy clients
  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  return token || null;
}

/**
 * Validate a session token.
 * Returns true if the token is valid and not expired.
 */
export function validateSession(token: string | null): boolean {
  if (!token) {
    return false;
  }
  const session = sessionModel.findByToken(token);
  return session !== null;
}

/**
 * Check for a valid API token in the Authorization Bearer header.
 * API tokens are for non-browser clients, so cookies and query params never carry one.
 */
export function hasValidApiToken(request: Request): boolean {
  const bearerToken = getBearerToken(request);
  return bearerToken !== null && apiTokenModel.verify(bearerToken);
}

/**
 * Middleware to require authentication by dashboard session or API token.
 * Returns a 401 Response if not authenticated, null if OK to proceed.
 */
export function requireAuth(request: Request): Response | null {
  const token = getSessionFromRequest(request);
  if (!validateSession(token) && !hasValidApiToken(request)) {
    return new Response("Unauthorized", {
      status: 401,
      headers: {
        "WWW-Authenticate": "Bearer",
        "Content-Type": "text/plain",
      },
    });
  }
  return null;
}

/**
 * Verify that state-changing cookie-authenticated requests originate from the same host.
 * Non-browser API clients using Bearer tokens or omitting browser origin headers are allowed.
 * Returns a 403 Response if cross-origin, null if OK to proceed.
 */
export function checkCsrfOrigin(request: Request): Response | null {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return null;
  }

  // Bearer-authenticated API clients are not vulnerable to cookie CSRF
  if (getBearerToken(request) && !getCookie(request, "session")) {
    return null;
  }

  const hostHeader = (
    request.headers.get("x-forwarded-host") ||
    request.headers.get("host") ||
    ""
  )
    .split(",")[0]
    .trim()
    .toLowerCase();

  const origin = request.headers.get("origin");
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (!hostHeader || originHost !== hostHeader) {
        return Response.json(
          { error: "Cross-origin request blocked" },
          { status: 403 }
        );
      }
      return null;
    } catch {
      return Response.json(
        { error: "Invalid Origin header" },
        { status: 403 }
      );
    }
  }

  const referer = request.headers.get("referer");
  if (referer) {
    try {
      const refererHost = new URL(referer).host.toLowerCase();
      if (!hostHeader || refererHost !== hostHeader) {
        return Response.json(
          { error: "Cross-origin request blocked" },
          { status: 403 }
        );
      }
      return null;
    } catch {
      return Response.json(
        { error: "Invalid Referer header" },
        { status: 403 }
      );
    }
  }

  const fetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return Response.json(
      { error: "Cross-origin request blocked" },
      { status: 403 }
    );
  }

  return null;
}

/**
 * Check if a request has access to a site.
 * Access is granted if:
 * 1. The site is public
 * 2. The request has a valid session
 * 3. The request has a valid share link token (query param or deploy_share cookie) for this site
 */
export function checkSiteAccess(request: Request, siteName: string): boolean {
  const site = siteModel.findByName(siteName);
  if (!site) {
    return false;
  }

  // Public sites are always accessible
  if (site.visibility === "public") {
    return true;
  }

  // Check for authenticated session
  const sessionToken = getSessionFromRequest(request);
  if (validateSession(sessionToken)) {
    return true;
  }

  // Check for valid share link (query parameter or HttpOnly deploy_share cookie)
  const url = new URL(request.url);
  const shareToken =
    url.searchParams.get("share_token") || getCookie(request, "deploy_share");
  if (shareToken) {
    const shareLink = shareLinkModel.findByToken(shareToken);
    if (shareLink && shareLink.site_id === site.id) {
      return true;
    }
  }

  return false;
}

/**
 * Create a session cookie string with HttpOnly, Secure, and SameSite flags.
 * Cookie expires in 7 days.
 */
export function createSessionCookie(token: string): string {
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  return `session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Expires=${expiresAt.toUTCString()}`;
}
