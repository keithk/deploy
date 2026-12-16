import type { Database } from "../database";

export const name = "018-pageviews";

export function up(db: Pick<Database, "run">): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS daily_pageviews (
      site TEXT NOT NULL,
      day TEXT NOT NULL,
      views INTEGER NOT NULL,
      PRIMARY KEY (site, day)
    )
  `);
}
