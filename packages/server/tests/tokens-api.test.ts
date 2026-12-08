// ABOUTME: Tests for the API tokens REST endpoint.
// ABOUTME: Validates listing, creation, revocation, and that only a dashboard session can manage tokens.

import { describe, test, expect, beforeEach, mock } from "bun:test";
import { mockModuleScoped } from "./helpers/mock-module";

type StoredToken = {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
};

const tokens = new Map<string, StoredToken>();

await mockModuleScoped("@keithk/deploy-core", () => ({
  sessionModel: {
    findByToken: mock((token: string) =>
      token === "valid-session" ? { token } : null
    ),
  },
  apiTokenModel: {
    list: mock(() => [...tokens.values()]),
    create: mock((name: string) => {
      const info = {
        id: `id-${tokens.size + 1}`,
        name,
        created_at: new Date().toISOString(),
        last_used_at: null,
      };
      tokens.set(info.id, info);
      return { token: "dpl_secret", info };
    }),
    delete: mock((id: string) => tokens.delete(id)),
    verify: mock((token: string) => token === "dpl_secret"),
  },
}));

// Import after mocking
const { handleTokensApi } = await import("../src/api/tokens");

function tokensRequest(path: string, init: RequestInit = {}): Request {
  return new Request(`http://localhost${path}`, {
    ...init,
    headers: { cookie: "session=valid-session", ...init.headers },
  });
}

describe("/api/tokens", () => {
  beforeEach(() => {
    tokens.clear();
  });

  test("creates a token and returns its value once", async () => {
    const response = await handleTokensApi(
      tokensRequest("/api/tokens", {
        method: "POST",
        body: JSON.stringify({ name: "  laptop MCP  " }),
      }),
      "/api/tokens"
    );

    expect(response!.status).toBe(201);
    const body = await response!.json();
    expect(body.token).toBe("dpl_secret");
    expect(body.name).toBe("laptop MCP");

    const list = await handleTokensApi(tokensRequest("/api/tokens"), "/api/tokens");
    const listed = await list!.json();
    expect(listed).toHaveLength(1);
    expect(listed[0].token).toBeUndefined();
  });

  test("rejects a missing name", async () => {
    const response = await handleTokensApi(
      tokensRequest("/api/tokens", {
        method: "POST",
        body: JSON.stringify({ name: "   " }),
      }),
      "/api/tokens"
    );
    expect(response!.status).toBe(400);
  });

  test("rejects an invalid body", async () => {
    const response = await handleTokensApi(
      tokensRequest("/api/tokens", { method: "POST", body: "not json" }),
      "/api/tokens"
    );
    expect(response!.status).toBe(400);
  });

  test("revokes a token", async () => {
    tokens.set("id-1", {
      id: "id-1",
      name: "old",
      created_at: new Date().toISOString(),
      last_used_at: null,
    });

    const response = await handleTokensApi(
      tokensRequest("/api/tokens/id-1", { method: "DELETE" }),
      "/api/tokens/id-1"
    );
    expect(response!.status).toBe(200);
    expect(tokens.size).toBe(0);
  });

  test("returns 404 when revoking an unknown token", async () => {
    const response = await handleTokensApi(
      tokensRequest("/api/tokens/nope", { method: "DELETE" }),
      "/api/tokens/nope"
    );
    expect(response!.status).toBe(404);
  });

  test("refuses to manage tokens with an API token", async () => {
    const response = await handleTokensApi(
      new Request("http://localhost/api/tokens", {
        headers: { authorization: "Bearer dpl_secret" },
      }),
      "/api/tokens"
    );
    expect(response!.status).toBe(403);
  });
});
