// ABOUTME: Adds the per-site analytics switch to the sites table.
// ABOUTME: When on, the proxy adds the Umami tracker to the site's HTML pages.

import type { Database } from "../database";

export const name = "019-site-analytics";

export function up(db: Database): void {
  db.run(`ALTER TABLE sites ADD COLUMN analytics_enabled INTEGER NOT NULL DEFAULT 0`);
}

export function down(db: Database): void {
  db.run(`ALTER TABLE sites DROP COLUMN analytics_enabled`);
}
