// ABOUTME: Core database class providing SQLite connection management and query execution.
// ABOUTME: Implements singleton pattern for consistent database access across the application.

import { Database as SQLiteDatabase, type Statement, type SQLQueryBindings } from "bun:sqlite";
import { join } from "path";
import { existsSync, mkdirSync } from "fs";
import { debug, error, info } from "../utils/logging";
import { MIGRATIONS } from "./migrations";

/**
 * Base Database class for managing SQLite connections
 */
export class Database {
  private static instance: Database;
  private db!: SQLiteDatabase;
  private dataDir: string;

  private constructor(options: { dataDir?: string } = {}) {
    // Set up data directory
    this.dataDir = options.dataDir || join(process.cwd(), "data");
    if (!existsSync(this.dataDir)) {
      mkdirSync(this.dataDir, { recursive: true });
    }

    this.connect();
  }

  /**
   * Get the singleton instance of the Database
   */
  public static getInstance(options?: { dataDir?: string }): Database {
    if (!Database.instance) {
      Database.instance = new Database(options);
    }
    return Database.instance;
  }

  /**
   * Connect to the SQLite database. Fails fast instead of silently falling back
   * to an ephemeral :memory: DB that would wipe sites and re-open setup.
   */
  private connect(): void {
    const dbPath = join(this.dataDir, "dialup-deploy.db");
    try {
      this.db = new SQLiteDatabase(dbPath);
    } catch (err) {
      error(`Failed to connect to database at ${dbPath}: ${err}`);
      throw err;
    }

    this.applyConnectionPragmas();
  }

  /**
   * WAL lets readers and writers proceed without blocking each other; busy_timeout
   * makes concurrent writers wait for the lock instead of failing immediately
   * (which is what produced "database is locked" errors when the metrics poller
   * collided with deploy/log writes). foreign_keys = ON ensures ON DELETE CASCADE
   * and referential integrity fire on every restart, not just after migrations.
   */
  private applyConnectionPragmas(): void {
    if (!this.db) return;
    try {
      this.db.run("PRAGMA journal_mode = WAL");
      this.db.run("PRAGMA busy_timeout = 5000");
      this.db.run("PRAGMA synchronous = NORMAL");
      this.db.run("PRAGMA foreign_keys = ON");
    } catch (err) {
      error(`Failed to apply connection pragmas: ${err}`);
    }
  }

  /**
   * Get the SQLite database connection
   */
  public getConnection(): SQLiteDatabase {
    return this.db;
  }

  /**
   * Execute a SQL statement
   */
  public run(sql: string, params: SQLQueryBindings[] = []): void {
    try {
      this.db.run(sql, params);
    } catch (err) {
      error(`Database error executing: ${sql}`);
      error(err);
      throw err;
    }
  }

  /**
   * Prepare a SQL statement
   */
  public prepare(sql: string): Statement {
    try {
      return this.db.prepare(sql);
    } catch (err) {
      error(`Database error preparing: ${sql}`);
      error(err);
      throw err;
    }
  }

  /**
   * Execute a query and return results
   */
  public query<T = Record<string, unknown>>(sql: string, params: SQLQueryBindings[] = []): T[] {
    try {
      const stmt = this.db.prepare(sql);
      return stmt.all(...(params || [])) as T[];
    } catch (err) {
      error(`Database error querying: ${sql}`);
      error(err);
      throw err;
    }
  }

  /**
   * Close the database connection
   */
  public close(): void {
    this.db.close();
  }

  /**
   * Run all pending migrations from the static migrations registry.
   * Each migration runs atomically inside a transaction so partial failures
   * never leave a half-migrated schema.
   */
  public async runMigrations(): Promise<void> {
    // Create migrations tracking table if it doesn't exist
    this.run(`
      CREATE TABLE IF NOT EXISTS _migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    // Get list of already applied migrations
    const applied = this.query<{ name: string }>(`SELECT name FROM _migrations`);
    const appliedNames = new Set(applied.map(m => m.name));

    for (const migration of MIGRATIONS) {
      if (appliedNames.has(migration.name)) {
        debug(`Migration ${migration.name} already applied`);
        continue;
      }

      try {
        info(`Running migration: ${migration.name}`);

        // SQLite ignores PRAGMA foreign_keys changes inside a transaction,
        // so toggle it outside the transaction for table-rebuild migrations.
        if (migration.disableForeignKeys) {
          this.db.run("PRAGMA foreign_keys = OFF");
        }

        const applyInTx = this.db.transaction(() => {
          migration.up(this);
          this.run(`INSERT INTO _migrations (name) VALUES (?)`, [migration.name]);
        });
        applyInTx();

        if (migration.disableForeignKeys) {
          this.db.run("PRAGMA foreign_keys = ON");
          const violations = this.query(`PRAGMA foreign_key_check`);
          if (violations.length > 0) {
            throw new Error(
              `Foreign key integrity check failed after migration ${migration.name}`
            );
          }
        }

        info(`Migration ${migration.name} applied successfully`);
      } catch (err) {
        error(`Failed to run migration ${migration.name}: ${err}`);
        throw err;
      } finally {
        this.db.run("PRAGMA foreign_keys = ON");
      }
    }
  }
}
