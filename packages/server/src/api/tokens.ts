// ABOUTME: REST API for API tokens used by non-browser clients such as the MCP server.
// ABOUTME: Lists, creates, and revokes tokens; a token's value is returned only once, on creation.

import { apiTokenModel } from "@keithk/deploy-core";
import { getSessionFromRequest, validateSession } from "../middleware/auth";

const MAX_NAME_LENGTH = 100;

/**
 * Handle /api/tokens requests.
 * Returns Response if handled, null if not a tokens request.
 */
export async function handleTokensApi(
  request: Request,
  path: string
): Promise<Response | null> {
  if (!path.startsWith("/api/tokens")) return null;

  // Managing tokens takes a dashboard session, so a leaked API token
  // cannot be used to mint replacements that outlive its revocation.
  if (!validateSession(getSessionFromRequest(request))) {
    return Response.json(
      { error: "API tokens can only be managed from the admin panel" },
      { status: 403 }
    );
  }

  const parts = path.split("/").filter(Boolean);
  const tokenId = parts[2];

  // GET /api/tokens - list tokens, without their values
  if (request.method === "GET" && parts.length === 2) {
    return Response.json(apiTokenModel.list());
  }

  // POST /api/tokens - create a token
  if (request.method === "POST" && parts.length === 2) {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body" }, { status: 400 });
    }

    const name =
      body && typeof body === "object" && typeof (body as any).name === "string"
        ? (body as any).name.trim()
        : "";
    if (!name) {
      return Response.json({ error: "Name is required" }, { status: 400 });
    }
    if (name.length > MAX_NAME_LENGTH) {
      return Response.json(
        { error: `Name must be ${MAX_NAME_LENGTH} characters or fewer` },
        { status: 400 }
      );
    }

    const { token, info } = apiTokenModel.create(name);
    return Response.json({ ...info, token }, { status: 201 });
  }

  // DELETE /api/tokens/:id - revoke a token
  if (request.method === "DELETE" && parts.length === 3 && tokenId) {
    if (!apiTokenModel.delete(tokenId)) {
      return Response.json({ error: "Token not found" }, { status: 404 });
    }
    return Response.json({ success: true });
  }

  return null;
}
