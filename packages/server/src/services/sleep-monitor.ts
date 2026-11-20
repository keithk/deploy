// ABOUTME: Background service that monitors idle sites and puts them to sleep.
// ABOUTME: Runs a 60-second interval check, stopping containers that exceed their inactivity threshold.

import { info, debug, error, siteModel } from "@keithk/deploy-core";
import { isDeployInProgress } from "./deploy";
import { stopSiteContainer } from "./site-ops";

const CHECK_INTERVAL_MS = 60_000;

let timerId: ReturnType<typeof setTimeout> | null = null;
let running = false;
let checking = false;

/**
 * Check all sleep-enabled sites and stop any that have been idle past their threshold.
 */
export async function checkForSleep(): Promise<void> {
  if (checking) {
    debug("Sleep monitor: previous check still running, skipping");
    return;
  }
  checking = true;

  try {
    debug("Sleep monitor: checking for idle sites");

    // Initialize last_request_at for running sleep-enabled sites that don't have one yet
    try {
      const allSites = siteModel.findAll();
      for (const site of allSites) {
        if (site.status === "running" && site.sleep_enabled && !site.last_request_at) {
          siteModel.updateLastRequest(site.id);
          debug(`Sleep monitor: initialized last_request_at for ${site.name}`);
        }
      }
    } catch (err) {
      error(`Sleep monitor: failed to initialize timestamps: ${err}`);
    }

    // Find sites that are eligible for sleep (idle past their threshold)
    let sleepySites: ReturnType<typeof siteModel.findSleepEligible>;
    try {
      sleepySites = siteModel.findSleepEligible();
    } catch (err) {
      error(`Sleep monitor: failed to query sleep-eligible sites: ${err}`);
      return;
    }

    for (const site of sleepySites) {
      if (isDeployInProgress(site.id)) {
        debug(`Sleep monitor: skipping ${site.name} because a deploy is in progress`);
        continue;
      }

      try {
        info(`Sleep monitor: putting ${site.name} to sleep`);

        try {
          await stopSiteContainer(site);
          debug(`Sleep monitor: stopped runtime for ${site.name}`);
        } catch (err) {
          error(`Sleep monitor: failed to stop runtime for ${site.name}: ${err}`);
          continue;
        }

        // Re-verify site wasn't deleted or redeployed while stopping
        const latest = siteModel.findById(site.id);
        if (!latest || latest.status !== "running" || isDeployInProgress(site.id)) {
          debug(`Sleep monitor: skipping status update for ${site.name} (state changed)`);
          continue;
        }

        // Update status to sleeping, preserving container_id and port for wake
        siteModel.updateStatus(
          site.id,
          "sleeping",
          latest.container_id ?? undefined,
          latest.port ?? undefined,
        );

        info(`Sleep monitor: ${site.name} is now sleeping`);
      } catch (err) {
        error(`Sleep monitor: error processing site ${site.name}: ${err}`);
      }
    }
  } finally {
    checking = false;
  }
}

function scheduleNextCheck(): void {
  if (!running) {
    return;
  }
  timerId = setTimeout(async () => {
    timerId = null;
    await checkForSleep();
    scheduleNextCheck();
  }, CHECK_INTERVAL_MS);
}

/**
 * Start the sleep monitor loop.
 */
export function startSleepMonitor(): void {
  if (running) {
    debug("Sleep monitor: already running");
    return;
  }

  running = true;
  info("Sleep monitor: started (checking every 60s)");
  scheduleNextCheck();
}

/**
 * Stop the sleep monitor loop.
 */
export function stopSleepMonitor(): void {
  if (!running && timerId === null) {
    return;
  }

  running = false;
  if (timerId !== null) {
    clearTimeout(timerId);
    timerId = null;
  }
  info("Sleep monitor: stopped");
}
