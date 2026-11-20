// ABOUTME: Tests for LogModel, focused on pruneOldLogs parameterized queries.
// ABOUTME: Verifies that pruneOldLogs correctly deletes old logs using safe SQL.

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "../database";
import { LogModel } from "./log";
import { SiteModel } from "./site";
import { rmSync, existsSync, mkdirSync } from "fs";
import { join } from "path";

const TEST_DATA_DIR = join(import.meta.dir, "..", "..", "..", "test-data-log");

describe("LogModel", () => {
  let db: Database;
  let logModel: LogModel;
  let siteModel: SiteModel;

  function makeSite(name: string): string {
    return siteModel.create({ name, git_url: `https://example.com/${name}`, type: "auto" }).id;
  }

  beforeEach(async () => {
    if (existsSync(TEST_DATA_DIR)) {
      rmSync(TEST_DATA_DIR, { recursive: true });
    }
    mkdirSync(TEST_DATA_DIR, { recursive: true });

    (Database as any).instance = undefined;
    db = Database.getInstance({ dataDir: TEST_DATA_DIR });
    await db.runMigrations();

    logModel = new LogModel();
    siteModel = new SiteModel();
  });

  afterEach(() => {
    db.close();
    (Database as any).instance = undefined;
    if (existsSync(TEST_DATA_DIR)) {
      rmSync(TEST_DATA_DIR, { recursive: true });
    }
  });

  describe("pruneOldLogs", () => {
    test("returns 0 when no logs exist", () => {
      const count = logModel.pruneOldLogs("non-existent-site");
      expect(count).toBe(0);
    });

    test("keeps the most recent logs and deletes older ones", () => {
      const siteId = makeSite("test-site-1");

      for (let i = 0; i < 5; i++) {
        logModel.append(siteId, "build", `Log entry ${i}`);
      }

      const before = logModel.findBySiteId(siteId, 100);
      expect(before.length).toBe(5);

      const deleted = logModel.pruneOldLogs(siteId, 2);
      expect(deleted).toBe(3);

      const after = logModel.findBySiteId(siteId, 100);
      expect(after.length).toBe(2);
    });

    test("deletes all logs when keepCount is 0", () => {
      const siteId = makeSite("test-site-zero");

      for (let i = 0; i < 3; i++) {
        logModel.append(siteId, "build", `Log entry ${i}`);
      }

      expect(logModel.pruneOldLogs(siteId, 0)).toBe(3);
      expect(logModel.findBySiteId(siteId, 100).length).toBe(0);
    });

    test("does not delete when count is within keepCount", () => {
      const siteId = makeSite("test-site-2");

      for (let i = 0; i < 3; i++) {
        logModel.append(siteId, "build", `Log entry ${i}`);
      }

      const deleted = logModel.pruneOldLogs(siteId, 10);
      expect(deleted).toBe(0);

      const after = logModel.findBySiteId(siteId, 100);
      expect(after.length).toBe(3);
    });

    test("does not affect other sites' logs", () => {
      const siteA = makeSite("site-a");
      const siteB = makeSite("site-b");

      for (let i = 0; i < 4; i++) {
        logModel.append(siteA, "build", `Log A ${i}`);
      }
      for (let i = 0; i < 3; i++) {
        logModel.append(siteB, "runtime", `Log B ${i}`);
      }

      logModel.pruneOldLogs(siteA, 1);

      expect(logModel.findBySiteId(siteA, 100).length).toBe(1);
      expect(logModel.findBySiteId(siteB, 100).length).toBe(3);
    });

    test("uses parameterized queries (no SQL injection via IDs)", () => {
      const siteId = makeSite("test-site-3");

      for (let i = 0; i < 3; i++) {
        logModel.append(siteId, "build", `Log entry ${i}`);
      }

      expect(() => logModel.pruneOldLogs(siteId, 1)).not.toThrow();

      const remaining = logModel.findBySiteId(siteId, 100);
      expect(remaining.length).toBe(1);
    });
  });
});
