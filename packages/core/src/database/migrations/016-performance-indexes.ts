// ABOUTME: Adds indexes for container_metrics retention pruning and per-site/action log queries.
// ABOUTME: Eliminates full table scans on hot paths and under SQLite write locks.

import type { Database } from "../database";

export const name = "016-performance-indexes";

export function up(db: Database): void {
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_container_metrics_recorded_at
    ON container_metrics(recorded_at)
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_logs_site_timestamp
    ON logs(site_id, timestamp DESC)
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_logs_action_timestamp
    ON logs(action_id, timestamp DESC)
  `);
}

export function down(db: Database): void {
  db.run(`DROP INDEX IF EXISTS idx_logs_action_timestamp`);
  db.run(`DROP INDEX IF EXISTS idx_logs_site_timestamp`);
  db.run(`DROP INDEX IF EXISTS idx_container_metrics_recorded_at`);
}
