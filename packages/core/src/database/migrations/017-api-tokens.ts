// ABOUTME: Adds the api_tokens table for long-lived API access (the MCP server, scripts).
// ABOUTME: Only a SHA-256 hash of each token is stored; the token itself is shown once at creation.

import type { Database } from "../database";

export const name = "017-api-tokens";

export function up(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    )
  `);
}

export function down(db: Database): void {
  db.run(`DROP TABLE IF EXISTS api_tokens`);
}
