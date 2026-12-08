// ABOUTME: Test file for ApiToken model operations.
// ABOUTME: Verifies create, verify, list, revoke, and that only a hash is stored.

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "../database";
import { ApiTokenModel, API_TOKEN_PREFIX } from "./api-token";
import { rmSync, existsSync, mkdirSync } from "fs";
import { join } from "path";

const TEST_DATA_DIR = join(import.meta.dir, "..", "..", "..", "test-data-api-token");

describe("ApiTokenModel", () => {
  let db: Database;
  let apiTokenModel: ApiTokenModel;

  beforeEach(async () => {
    if (existsSync(TEST_DATA_DIR)) {
      rmSync(TEST_DATA_DIR, { recursive: true });
    }
    mkdirSync(TEST_DATA_DIR, { recursive: true });

    // Reset singleton to get fresh instance
    (Database as any).instance = undefined;
    db = Database.getInstance({ dataDir: TEST_DATA_DIR });
    await db.runMigrations();

    apiTokenModel = new ApiTokenModel();
  });

  afterEach(() => {
    db.close();
    (Database as any).instance = undefined;
    if (existsSync(TEST_DATA_DIR)) {
      rmSync(TEST_DATA_DIR, { recursive: true });
    }
  });

  test("create returns a prefixed token and its details", () => {
    const { token, info } = apiTokenModel.create("Claude MCP");

    expect(token.startsWith(API_TOKEN_PREFIX)).toBe(true);
    expect(token.length).toBe(API_TOKEN_PREFIX.length + 64);
    expect(info.name).toBe("Claude MCP");
    expect(info.last_used_at).toBeNull();
  });

  test("the token itself is never stored", () => {
    const { token } = apiTokenModel.create("Claude MCP");

    const rows = db.query<Record<string, unknown>>(`SELECT * FROM api_tokens`);
    expect(rows.length).toBe(1);
    expect(JSON.stringify(rows[0])).not.toContain(token);
    expect(JSON.stringify(rows[0])).not.toContain(token.slice(API_TOKEN_PREFIX.length));
  });

  test("verify accepts a created token and records its use", () => {
    const { token, info } = apiTokenModel.create("Claude MCP");

    expect(apiTokenModel.verify(token)).toBe(true);

    const listed = apiTokenModel.list().find((item) => item.id === info.id);
    expect(listed?.last_used_at).not.toBeNull();
  });

  test("verify rejects unknown, unprefixed and altered tokens", () => {
    const { token } = apiTokenModel.create("Claude MCP");

    expect(apiTokenModel.verify(API_TOKEN_PREFIX + "0".repeat(64))).toBe(false);
    expect(apiTokenModel.verify(token.slice(API_TOKEN_PREFIX.length))).toBe(false);
    expect(apiTokenModel.verify(token + "0")).toBe(false);
    expect(apiTokenModel.verify("")).toBe(false);
  });

  test("list returns tokens without their hashes", () => {
    apiTokenModel.create("first");
    apiTokenModel.create("second");

    const listed = apiTokenModel.list();
    expect(listed.map((item) => item.name).sort()).toEqual(["first", "second"]);
    for (const item of listed) {
      expect("token_hash" in item).toBe(false);
    }
  });

  test("a revoked token stops working", () => {
    const { token, info } = apiTokenModel.create("Claude MCP");

    expect(apiTokenModel.delete(info.id)).toBe(true);
    expect(apiTokenModel.verify(token)).toBe(false);
    expect(apiTokenModel.list()).toEqual([]);
  });

  test("delete returns false for an unknown ID", () => {
    expect(apiTokenModel.delete("nope")).toBe(false);
  });
});
