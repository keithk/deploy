// ABOUTME: Model for long-lived API tokens (the MCP server, scripts) in the api_tokens table.
// ABOUTME: Stores only a SHA-256 hash of each token; the token itself is returned once, at creation.

import { randomUUID, randomBytes, createHash } from "crypto";
import { Database } from "../database";
import type { ApiToken } from "../schema";

/** Marks a token as an API token, so it is never mistaken for a dashboard session. */
export const API_TOKEN_PREFIX = "dpl_";

/** How often last_used_at is rewritten for a token that is in constant use. */
const LAST_USED_RESOLUTION_MS = 60 * 1000;

/** What the dashboard may know about a token: everything but its hash. */
export type ApiTokenInfo = Omit<ApiToken, "token_hash">;

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * API token model. Tokens do not expire; revoking one deletes it.
 */
export class ApiTokenModel {
  private get db(): Database {
    return Database.getInstance();
  }

  /**
   * Create a token. The returned `token` is the only time it exists in the clear.
   */
  public create(name: string): { token: string; info: ApiTokenInfo } {
    const token = API_TOKEN_PREFIX + randomBytes(32).toString("hex");
    const info: ApiTokenInfo = {
      id: randomUUID(),
      name,
      created_at: new Date().toISOString(),
      last_used_at: null,
    };

    this.db
      .prepare(
        `INSERT INTO api_tokens (id, name, token_hash, created_at, last_used_at)
         VALUES (?, ?, ?, ?, NULL)`
      )
      .run(info.id, info.name, hashToken(token), info.created_at);

    return { token, info };
  }

  /**
   * Check a presented token. Returns true if it matches a stored token, and
   * records that it was used.
   */
  public verify(token: string): boolean {
    if (!token.startsWith(API_TOKEN_PREFIX)) {
      return false;
    }
    const results = this.db.query<ApiToken>(
      `SELECT * FROM api_tokens WHERE token_hash = ? LIMIT 1`,
      [hashToken(token)]
    );
    if (results.length === 0) {
      return false;
    }

    const found = results[0];
    const now = Date.now();
    const lastUsed = found.last_used_at ? Date.parse(found.last_used_at) : 0;
    if (now - lastUsed >= LAST_USED_RESOLUTION_MS) {
      this.db
        .prepare(`UPDATE api_tokens SET last_used_at = ? WHERE id = ?`)
        .run(new Date(now).toISOString(), found.id);
    }
    return true;
  }

  /**
   * All tokens, newest first, without their hashes.
   */
  public list(): ApiTokenInfo[] {
    return this.db.query<ApiTokenInfo>(
      `SELECT id, name, created_at, last_used_at FROM api_tokens ORDER BY created_at DESC`
    );
  }

  /**
   * Revoke a token by ID. Returns false if there was no such token.
   */
  public delete(id: string): boolean {
    const results = this.db.query<{ id: string }>(
      `SELECT id FROM api_tokens WHERE id = ? LIMIT 1`,
      [id]
    );
    if (results.length === 0) {
      return false;
    }
    this.db.prepare(`DELETE FROM api_tokens WHERE id = ?`).run(id);
    return true;
  }
}

// Export a singleton instance
export const apiTokenModel = new ApiTokenModel();
