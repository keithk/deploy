// ABOUTME: Background service that samples docker stats for every running container every 5s.
// ABOUTME: Writes rows to container_metrics and prunes rows older than 7 days in the same tick.

import { $ } from "bun";
import { info, debug, error, siteModel, containerMetricModel, type Site } from "@keithk/deploy-core";
import { getPrimaryContainerName } from "./site-ops";

const POLL_INTERVAL_MS = 5_000;
const RETENTION_DAYS = 7;

let timerId: ReturnType<typeof setTimeout> | null = null;
let running = false;
let ticking = false;

/**
 * Parse "123.4MiB / 512MiB" style strings from docker stats MemUsage field.
 * Returns bytes. Returns 0 if unparseable.
 */
function parseDockerBytes(raw: string): number {
  const trimmed = raw.trim();

  // Docker reports in B, KiB, MiB, GiB, kB, MB, GB
  const match = trimmed.match(/^([\d.]+)\s*(B|kB|KiB|MB|MiB|GB|GiB)$/i);
  if (!match) return 0;

  const value = parseFloat(match[1]);
  const unit = match[2].toLowerCase();

  switch (unit) {
    case "b":   return Math.round(value);
    case "kb":  return Math.round(value * 1_000);
    case "kib": return Math.round(value * 1_024);
    case "mb":  return Math.round(value * 1_000_000);
    case "mib": return Math.round(value * 1_048_576);
    case "gb":  return Math.round(value * 1_000_000_000);
    case "gib": return Math.round(value * 1_073_741_824);
    default:    return 0;
  }
}

/**
 * Parse "1.23kB / 4.56MB" style string from docker stats NetIO field.
 * Returns [rxBytes, txBytes]. Returns [0, 0] if unparseable.
 */
function parseNetIO(raw: string): [number, number] {
  const parts = raw.split("/").map((s) => s.trim());
  if (parts.length !== 2) return [0, 0];
  return [parseDockerBytes(parts[0]), parseDockerBytes(parts[1])];
}

/**
 * Parse "12.34%" CPU percentage from docker stats CPUPerc field.
 * Returns 0 if unparseable.
 */
function parseCpuPct(raw: string): number {
  const match = raw.trim().match(/^([\d.]+)%$/);
  if (!match) return 0;
  return parseFloat(match[1]);
}

interface DockerStatsJson {
  Name?: string;
  CPUPerc: string;
  MemUsage: string;
  NetIO: string;
}

export interface ContainerSample {
  cpu_pct: number;
  mem_bytes: number;
  mem_limit_bytes: number;
  net_rx_bytes: number;
  net_tx_bytes: number;
}

function parseStatsJson(json: DockerStatsJson): ContainerSample {
  const cpu_pct = parseCpuPct(json.CPUPerc);
  const memParts = json.MemUsage.split("/").map((s) => s.trim());
  const mem_bytes = memParts[0] ? parseDockerBytes(memParts[0]) : 0;
  const mem_limit_bytes = memParts[1] ? parseDockerBytes(memParts[1]) : 0;
  const [net_rx_bytes, net_tx_bytes] = parseNetIO(json.NetIO);
  return { cpu_pct, mem_bytes, mem_limit_bytes, net_rx_bytes, net_tx_bytes };
}

/**
 * Sample docker stats for a single container name.
 * Returns null if Docker is unreachable or the container is not running.
 */
export async function sampleContainer(
  containerName: string
): Promise<ContainerSample | null> {
  try {
    const raw = await $`docker stats --no-stream --format '{{json .}}' ${containerName}`.text();
    const trimmed = raw.trim();
    if (!trimmed) return null;

    const json: DockerStatsJson = JSON.parse(trimmed);
    return parseStatsJson(json);
  } catch {
    return null;
  }
}

/**
 * Sample docker stats for many containers in a single `docker stats` call.
 * Falls back to empty map if Docker is unreachable; if a container name is missing
 * and causes batch failure, falls back to per-container sampling in parallel.
 */
async function sampleContainersBatch(
  containerNames: string[]
): Promise<Map<string, ContainerSample>> {
  const samples = new Map<string, ContainerSample>();
  if (containerNames.length === 0) return samples;

  try {
    const proc = Bun.spawn(
      ["docker", "stats", "--no-stream", "--format", "{{json .}}", ...containerNames],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [raw, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);

    if (exitCode === 0 && raw.trim()) {
      for (const line of raw.trim().split("\n")) {
        if (!line.trim()) continue;
        try {
          const json: DockerStatsJson = JSON.parse(line);
          if (json.Name) {
            samples.set(json.Name.replace(/^\//, ""), parseStatsJson(json));
          }
        } catch {
          // Skip malformed lines
        }
      }
      return samples;
    }
  } catch {
    // Fall through to per-container fallback
  }

  // Fallback when one stale/stopped container name causes the batch command to error:
  // query containers concurrently so a single missing container doesn't drop the others.
  await Promise.all(
    containerNames.map(async (name) => {
      const sample = await sampleContainer(name);
      if (sample) samples.set(name, sample);
    })
  );
  return samples;
}

/**
 * One full poll + prune cycle. Exported so tests can call it directly.
 */
export async function tick(): Promise<void> {
  if (ticking) {
    debug("MetricsPoller: skipping overlapping tick");
    return;
  }
  ticking = true;
  try {
    debug("MetricsPoller: tick");

    const now = new Date().toISOString();
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();

    let runningSites: Site[];
    try {
      runningSites = siteModel.findAll().filter((s) => s.status === "running");
    } catch (err) {
      error(`MetricsPoller: failed to query sites: ${err}`);
      return;
    }

    // Resolve container names concurrently
    const resolved: Array<{ siteId: string; siteName: string; containerName: string }> = [];
    await Promise.all(
      runningSites.map(async (site) => {
        try {
          const containerName = await getPrimaryContainerName(site);
          resolved.push({ siteId: site.id, siteName: site.name, containerName });
        } catch (err) {
          debug(`MetricsPoller: could not resolve container name for ${site.name}: ${err}`);
        }
      })
    );

    if (resolved.length > 0) {
      const samples = await sampleContainersBatch(resolved.map((r) => r.containerName));
      for (const { siteId, siteName, containerName } of resolved) {
        const sample = samples.get(containerName);
        if (!sample) {
          debug(`MetricsPoller: no sample for ${containerName} (not running or Docker unavailable)`);
          continue;
        }
        try {
          containerMetricModel.insert({
            site_id: siteId,
            recorded_at: now,
            ...sample,
          });
          debug(`MetricsPoller: recorded metrics for ${siteName} cpu=${sample.cpu_pct.toFixed(1)}%`);
        } catch (err) {
          error(`MetricsPoller: error recording metrics for ${containerName}: ${err}`);
        }
      }
    }

    // Prune old rows after inserting new ones (indexed on recorded_at)
    try {
      containerMetricModel.pruneOld(cutoff);
      debug(`MetricsPoller: pruned rows before ${cutoff}`);
    } catch (err) {
      error(`MetricsPoller: failed to prune old rows: ${err}`);
    }
  } finally {
    ticking = false;
  }
}

function scheduleNextTick(): void {
  if (!running) return;
  timerId = setTimeout(async () => {
    timerId = null;
    try {
      await tick();
    } finally {
      scheduleNextTick();
    }
  }, POLL_INTERVAL_MS);
}

/**
 * Start the metrics poller. No-op if already running.
 */
export function startMetricsPoller(): void {
  if (running) {
    debug("MetricsPoller: already running");
    return;
  }

  running = true;
  info(`MetricsPoller: started (sampling every ${POLL_INTERVAL_MS / 1000}s, retaining ${RETENTION_DAYS} days)`);
  scheduleNextTick();
}

/**
 * Stop the metrics poller.
 */
export function stopMetricsPoller(): void {
  if (!running && timerId === null) return;
  running = false;
  if (timerId !== null) {
    clearTimeout(timerId);
    timerId = null;
  }
  info("MetricsPoller: stopped");
}
