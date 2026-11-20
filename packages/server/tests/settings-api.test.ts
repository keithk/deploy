// ABOUTME: Tests for the settings REST API endpoint.
// ABOUTME: Validates settings retrieval, updates, GitHub token encryption, and hostname validation.

import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { mockModuleScoped } from "./helpers/mock-module";

const settingsStore = new Map<string, string>();

await mockModuleScoped("@keithk/deploy-core", () => ({
  settingsModel: {
    get: mock((key: string) => settingsStore.get(key) ?? null),
    set: mock((key: string, value: string) => {
      settingsStore.set(key, value);
    }),
    delete: mock((key: string) => settingsStore.delete(key)),
    getAll: mock(() => Object.fromEntries(settingsStore.entries())),
  },
  updateCaddyConfig: mock(async () => ({ success: true, message: "Caddy updated" })),
}));

// Import after mocking
const { handleSettingsApi } = await import("../src/api/settings");

describe("GET /api/settings", () => {
  const originalEnv = process.env.PROJECT_DOMAIN;

  beforeEach(() => {
    settingsStore.clear();
    process.env.PROJECT_DOMAIN = "example.com";
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env.PROJECT_DOMAIN = originalEnv;
    } else {
      delete process.env.PROJECT_DOMAIN;
    }
  });

  test("returns domain setting from PROJECT_DOMAIN when unset in DB", async () => {
    const request = new Request("http://localhost/api/settings");
    const response = await handleSettingsApi(request);

    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);

    const body = await response!.json();
    expect(body.domain).toBe("example.com");
    expect(body.github_configured).toBe(false);
  });

  test("falls back to localhost when PROJECT_DOMAIN and DB domain are not set", async () => {
    delete process.env.PROJECT_DOMAIN;

    const request = new Request("http://localhost/api/settings");
    const response = await handleSettingsApi(request);

    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);

    const body = await response!.json();
    expect(body.domain).toBe("localhost");
  });
});

describe("PUT /api/settings", () => {
  const originalKey = process.env.DEPLOY_ENCRYPTION_KEY;

  beforeEach(() => {
    settingsStore.clear();
    process.env.DEPLOY_ENCRYPTION_KEY = "a".repeat(64);
  });

  afterEach(() => {
    if (originalKey !== undefined) {
      process.env.DEPLOY_ENCRYPTION_KEY = originalKey;
    } else {
      delete process.env.DEPLOY_ENCRYPTION_KEY;
    }
  });

  test("encrypts github_token at rest and does not expose plaintext", async () => {
    const request = new Request("http://localhost/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ github_token: "ghp_supersecret123" }),
    });

    const response = await handleSettingsApi(request);
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);

    const body = await response!.json();
    expect(body.github_configured).toBe(true);

    const stored = settingsStore.get("github_token");
    expect(stored).toBeDefined();
    expect(stored!.startsWith("enc:")).toBe(true);
    expect(stored).not.toContain("ghp_supersecret123");
  });

  test("rejects invalid domain hostnames with 400", async () => {
    const request = new Request("http://localhost/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ domain: "bad domain\n{ import evil }" }),
    });

    const response = await handleSettingsApi(request);
    expect(response).not.toBeNull();
    expect(response!.status).toBe(400);
  });

  test("returns 400 on malformed JSON body", async () => {
    const request = new Request("http://localhost/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });

    const response = await handleSettingsApi(request);
    expect(response).not.toBeNull();
    expect(response!.status).toBe(400);
  });
});

describe("handleSettingsApi routing", () => {
  test("returns null for unsupported methods", async () => {
    const request = new Request("http://localhost/api/settings", {
      method: "POST",
    });
    const response = await handleSettingsApi(request);

    expect(response).toBeNull();
  });
});
