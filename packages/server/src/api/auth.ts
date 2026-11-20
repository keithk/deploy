// ABOUTME: Auth API endpoints for password-based login, logout, and initial setup.
// ABOUTME: Handles session creation/deletion and password management via settings table.

import { sessionModel, settingsModel } from "@keithk/deploy-core";
import {
  getSessionFromRequest,
  validateSession,
  createSessionCookie,
} from "../middleware/auth";

const PASSWORD_HASH_KEY = "password_hash";
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;

interface LoginAttemptRecord {
  count: number;
  resetAt: number;
}

const loginAttempts = new Map<string, LoginAttemptRecord>();
let setupInProgress = false;

function getClientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }
  return request.headers.get("x-real-ip")?.trim() || "local";
}

function checkLoginRateLimit(clientKey: string): number | null {
  const now = Date.now();
  const record = loginAttempts.get(clientKey);
  if (!record) return null;
  if (now >= record.resetAt) {
    loginAttempts.delete(clientKey);
    return null;
  }
  if (record.count >= LOGIN_MAX_ATTEMPTS) {
    return Math.max(1, Math.ceil((record.resetAt - now) / 1000));
  }
  return null;
}

function recordFailedLogin(clientKey: string): void {
  const now = Date.now();
  // Prune expired entries opportunistically to keep memory bounded
  if (loginAttempts.size > 1000) {
    for (const [k, v] of loginAttempts.entries()) {
      if (now >= v.resetAt) {
        loginAttempts.delete(k);
      }
    }
  }
  const existing = loginAttempts.get(clientKey);
  if (!existing || now >= existing.resetAt) {
    loginAttempts.set(clientKey, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    existing.count += 1;
  }
}

export function resetLoginRateLimit(): void {
  loginAttempts.clear();
}

/**
 * Handle /api/auth/* requests.
 * These endpoints are unauthenticated (they handle authentication itself).
 */
export async function handleAuthApi(
  request: Request,
  path: string
): Promise<Response | null> {
  const method = request.method;

  // POST /api/auth/login
  if (path === "/api/auth/login" && method === "POST") {
    return handleLogin(request);
  }

  // POST /api/auth/logout
  if (path === "/api/auth/logout" && method === "POST") {
    return handleLogout(request);
  }

  // GET /api/auth/check
  if (path === "/api/auth/check" && method === "GET") {
    return handleCheck(request);
  }

  // POST /api/auth/setup
  if (path === "/api/auth/setup" && method === "POST") {
    return handleSetup(request);
  }

  return null;
}

/**
 * Check if a password has been configured.
 */
export function isPasswordConfigured(): boolean {
  return settingsModel.get(PASSWORD_HASH_KEY) !== null;
}

async function handleLogin(request: Request): Promise<Response> {
  const passwordHash = settingsModel.get(PASSWORD_HASH_KEY);
  if (!passwordHash) {
    return Response.json(
      { error: "No password configured. Use /api/auth/setup first." },
      { status: 400 }
    );
  }

  const clientKey = getClientKey(request);
  const retryAfter = checkLoginRateLimit(clientKey);
  if (retryAfter !== null) {
    return Response.json(
      { error: "Too many failed login attempts. Please try again later." },
      { status: 429, headers: { "Retry-After": String(retryAfter) } }
    );
  }

  let body: { password?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid request body" }, { status: 400 });
  }

  if (!body || typeof body.password !== "string" || body.password.length === 0) {
    return Response.json({ error: "Password is required" }, { status: 400 });
  }

  const valid = await Bun.password.verify(body.password, passwordHash);
  if (!valid) {
    recordFailedLogin(clientKey);
    return Response.json({ error: "Invalid password" }, { status: 401 });
  }

  loginAttempts.delete(clientKey);
  const session = sessionModel.create(7);
  const cookie = createSessionCookie(session.token);

  return Response.json(
    { success: true },
    { headers: { "Set-Cookie": cookie } }
  );
}

async function handleLogout(request: Request): Promise<Response> {
  const token = getSessionFromRequest(request);
  if (token) {
    sessionModel.delete(token);
  }

  // Clear the session cookie
  const clearCookie =
    "session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";

  return Response.json(
    { success: true },
    { headers: { "Set-Cookie": clearCookie } }
  );
}

async function handleCheck(request: Request): Promise<Response> {
  const token = getSessionFromRequest(request);
  const authenticated = validateSession(token);
  const needsSetup = !isPasswordConfigured();

  return Response.json({ authenticated, needsSetup });
}

async function handleSetup(request: Request): Promise<Response> {
  // Only allow setup if no password exists yet and no setup is in progress
  if (isPasswordConfigured() || setupInProgress) {
    return Response.json(
      { error: "Password already configured. Use the CLI to change it." },
      { status: 403 }
    );
  }

  let body: { password?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid request body" }, { status: 400 });
  }

  if (!body || typeof body.password !== "string" || body.password.length < 8) {
    return Response.json(
      { error: "Password must be at least 8 characters" },
      { status: 400 }
    );
  }

  // Re-check right before acquiring lock so concurrent requests cannot race
  if (isPasswordConfigured() || setupInProgress) {
    return Response.json(
      { error: "Password already configured. Use the CLI to change it." },
      { status: 403 }
    );
  }

  setupInProgress = true;
  try {
    const hash = await Bun.password.hash(body.password, {
      algorithm: "argon2id",
    });
    if (isPasswordConfigured()) {
      return Response.json(
        { error: "Password already configured. Use the CLI to change it." },
        { status: 403 }
      );
    }
    settingsModel.set(PASSWORD_HASH_KEY, hash);

    // Create a session so the user is logged in immediately
    const session = sessionModel.create(7);
    const cookie = createSessionCookie(session.token);

    return Response.json(
      { success: true },
      { headers: { "Set-Cookie": cookie } }
    );
  } finally {
    setupInProgress = false;
  }
}
