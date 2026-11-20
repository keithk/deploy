// ABOUTME: Model for ContainerMetric CRUD operations against the container_metrics table.
// ABOUTME: Provides insert, query-by-site-with-since, and retention pruning.

import { randomUUID } from "crypto";
import { Database } from "../database";
import type { ContainerMetric } from "../schema";

export interface InsertContainerMetricData {
  site_id: string;
  recorded_at: string;
  cpu_pct: number;
  mem_bytes: number;
  mem_limit_bytes: number;
  net_rx_bytes: number;
  net_tx_bytes: number;
}

export class ContainerMetricModel {
  private get db(): Database {
    return Database.getInstance();
  }

  /**
   * Insert a new metric sample row.
   */
  public insert(data: InsertContainerMetricData): void {
    this.db
      .prepare(
        `INSERT INTO container_metrics
         (id, site_id, recorded_at, cpu_pct, mem_bytes, mem_limit_bytes, net_rx_bytes, net_tx_bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        randomUUID(),
        data.site_id,
        data.recorded_at,
        data.cpu_pct,
        data.mem_bytes,
        data.mem_limit_bytes,
        data.net_rx_bytes,
        data.net_tx_bytes
      );
  }

  /**
   * Return samples for a site recorded on or after `since` (ISO-8601), oldest first.
   * When there are more rows than `limit` (e.g. 24h/7d at 5s polling), downsample
   * into evenly spaced buckets spanning the full [since, now] range rather than
   * truncating to only the oldest `limit` samples.
   */
  public findBySite(
    siteId: string,
    since: string,
    limit: number = 4032
  ): ContainerMetric[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const countRow = this.db.query<{ total: number }>(
      `SELECT COUNT(*) as total FROM container_metrics
       WHERE site_id = ? AND recorded_at >= ?`,
      [siteId, since]
    );
    const total = countRow[0]?.total ?? 0;

    if (total <= safeLimit) {
      return this.db.query<ContainerMetric>(
        `SELECT * FROM container_metrics
         WHERE site_id = ? AND recorded_at >= ?
         ORDER BY recorded_at ASC
         LIMIT ?`,
        [siteId, since, safeLimit]
      );
    }

    // Group ordered samples into `safeLimit` evenly sized buckets covering the full range.
    const bucketSize = Math.ceil(total / safeLimit);
    return this.db.query<ContainerMetric>(
      `WITH ordered AS (
         SELECT *,
           CAST((ROW_NUMBER() OVER (ORDER BY recorded_at ASC) - 1) / ? AS INTEGER) AS bucket
         FROM container_metrics
         WHERE site_id = ? AND recorded_at >= ?
       )
       SELECT
         MIN(id) AS id,
         site_id,
         MAX(recorded_at) AS recorded_at,
         AVG(cpu_pct) AS cpu_pct,
         CAST(ROUND(AVG(mem_bytes)) AS INTEGER) AS mem_bytes,
         MAX(mem_limit_bytes) AS mem_limit_bytes,
         MAX(net_rx_bytes) AS net_rx_bytes,
         MAX(net_tx_bytes) AS net_tx_bytes
       FROM ordered
       GROUP BY bucket
       ORDER BY recorded_at ASC
       LIMIT ?`,
      [bucketSize, siteId, since, safeLimit]
    );
  }

  /**
   * Return the newest sample for each requested site in one query.
   */
  public findLatestBySiteIds(siteIds: string[]): Map<string, ContainerMetric> {
    if (siteIds.length === 0) return new Map();

    const placeholders = siteIds.map(() => "?").join(",");
    const rows = this.db.query<ContainerMetric>(
      `SELECT metrics.*
       FROM container_metrics metrics
       INNER JOIN (
         SELECT site_id, MAX(recorded_at) AS recorded_at
         FROM container_metrics
         WHERE site_id IN (${placeholders})
         GROUP BY site_id
       ) latest
         ON metrics.site_id = latest.site_id
        AND metrics.recorded_at = latest.recorded_at`,
      siteIds
    );

    return new Map(rows.map((row) => [row.site_id, row]));
  }

  /**
   * Delete all rows recorded before `beforeIso`. Called every poller tick for retention.
   */
  public pruneOld(beforeIso: string): void {
    this.db
      .prepare(`DELETE FROM container_metrics WHERE recorded_at < ?`)
      .run(beforeIso);
  }
}

export const containerMetricModel = new ContainerMetricModel();
