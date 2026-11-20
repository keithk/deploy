// ABOUTME: REST API endpoint for system-level operations.
// ABOUTME: Handles updates, version info, and rolling restarts.

import { requireAuth } from "../middleware/auth";
import { spawn } from "bun";
import { dirname, join } from "path";
import {
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  existsSync,
} from "fs";

interface UpdateStatus {
  status: "idle" | "updating" | "success" | "error";
  message?: string;
  startedAt?: string;
  completedAt?: string;
}

let updateStatus: UpdateStatus = { status: "idle" };

// A rolling update restarts this very server, so update progress is tracked in
// a shared file the detached deploy job writes and any instance can read —
// in-memory status can't survive the restart. Lives in the git-ignored data/.
const STATUS_FILE = join(process.cwd(), "data", "update-status.json");

// A stuck "updating" (e.g. the box was rebooted mid-deploy) shouldn't block
// updates forever; treat one older than this as stale.
const STALE_UPDATE_MS = 15 * 60 * 1000;

function readUpdateStatusFile(): UpdateStatus | null {
  try {
    if (!existsSync(STATUS_FILE)) return null;
    return JSON.parse(readFileSync(STATUS_FILE, "utf8")) as UpdateStatus;
  } catch {
    return null;
  }
}

function writeUpdateStatusFile(status: UpdateStatus): void {
  try {
    mkdirSync(dirname(STATUS_FILE), { recursive: true });
    const tmpPath = `${STATUS_FILE}.tmp.${process.pid}`;
    writeFileSync(tmpPath, JSON.stringify(status));
    renameSync(tmpPath, STATUS_FILE);
  } catch {
    // Non-fatal: the file is a convenience mirror of updateStatus.
  }
}

function isUpdateInProgress(status: UpdateStatus): boolean {
  if (status.status !== "updating") return false;
  if (!status.startedAt) return true;
  return Date.now() - Date.parse(status.startedAt) < STALE_UPDATE_MS;
}

async function runCmd(
  args: string[],
  cwd: string
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = spawn(args, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
}

/**
 * Get current git commit info (local only — never blocks on network fetch).
 */
async function getVersionInfo(): Promise<{
  commit: string;
  branch: string;
  date: string;
  remote?: string;
}> {
  const cwd = process.cwd();

  try {
    const [commitRes, branchRes, dateRes, remoteRes] = await Promise.all([
      runCmd(["git", "rev-parse", "--short", "HEAD"], cwd),
      runCmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd),
      runCmd(["git", "log", "-1", "--format=%ci"], cwd),
      runCmd(["git", "rev-parse", "--short", "origin/main"], cwd),
    ]);

    const commit = commitRes.exitCode === 0 ? commitRes.stdout : "unknown";
    const branch = branchRes.exitCode === 0 ? branchRes.stdout : "unknown";
    const date = dateRes.exitCode === 0 ? dateRes.stdout : "unknown";
    const remote = remoteRes.exitCode === 0 ? remoteRes.stdout : undefined;

    return {
      commit,
      branch,
      date,
      remote: remote && remote !== commit ? remote : undefined,
    };
  } catch {
    return { commit: "unknown", branch: "unknown", date: "unknown" };
  }
}

/**
 * Check for available updates
 */
async function checkForUpdates(): Promise<{
  updateAvailable: boolean;
  currentCommit: string;
  latestCommit: string;
  commitsBehind: number;
}> {
  const cwd = process.cwd();

  try {
    // Fetch latest from remote
    await runCmd(["git", "fetch", "origin", "main"], cwd);

    const [currentRes, latestRes, behindRes] = await Promise.all([
      runCmd(["git", "rev-parse", "--short", "HEAD"], cwd),
      runCmd(["git", "rev-parse", "--short", "origin/main"], cwd),
      runCmd(["git", "rev-list", "--count", "HEAD..origin/main"], cwd),
    ]);

    const currentCommit = currentRes.exitCode === 0 ? currentRes.stdout : "unknown";
    const latestCommit = latestRes.exitCode === 0 ? latestRes.stdout : "unknown";
    const parsedBehind = parseInt(behindRes.stdout, 10);
    const commitsBehind = Number.isFinite(parsedBehind) ? parsedBehind : 0;

    return {
      updateAvailable: commitsBehind > 0,
      currentCommit,
      latestCommit,
      commitsBehind,
    };
  } catch {
    return {
      updateAvailable: false,
      currentCommit: "unknown",
      latestCommit: "unknown",
      commitsBehind: 0,
    };
  }
}

/**
 * Kick off a zero-downtime rolling update.
 *
 * The deploy restarts this very server, so it can't run as a child of this
 * process: with KillMode=control-group, `systemctl restart deploy` would kill
 * the deploy script mid-run. Instead we launch scripts/rolling-deploy.sh as a
 * transient systemd unit (via a narrowly-scoped passwordless sudo rule), which
 * runs outside this service's cgroup and survives the restart. That detached
 * job owns the shared status file from launch onward; the poller reads it.
 *
 * Paths are hardcoded to the standard single-tenant install at /home/deploy/
 * deploy so they match the sudoers grant and the unit's WorkingDirectory.
 */
async function performRollingUpdate(): Promise<void> {
  const DEPLOY_DIR = "/home/deploy/deploy";
  const scriptPath = `${DEPLOY_DIR}/scripts/rolling-deploy.sh`;
  const startedAt = new Date().toISOString();

  const starting: UpdateStatus = {
    status: "updating",
    message: "Starting rolling deploy...",
    startedAt,
  };
  updateStatus = starting;
  writeUpdateStatusFile(starting);

  if (!existsSync(scriptPath)) {
    const failed: UpdateStatus = {
      status: "error",
      message: `Rolling deploy script not found at ${scriptPath}`,
      startedAt,
      completedAt: new Date().toISOString(),
    };
    updateStatus = failed;
    writeUpdateStatusFile(failed);
    return;
  }

  // Launch detached, then return — the launcher runs `systemd-run` (no --wait),
  // which exits as soon as the transient unit starts. We only await the launch
  // to catch start failures (e.g. the unit name is busy because a deploy is
  // already running). The launcher is a fixed root-owned script so the sudo
  // grant is a bare path with no fragile argument matching.
  try {
    const res = await runCmd(
      ["sudo", "/usr/local/sbin/deploy-rolling-launch"],
      DEPLOY_DIR
    );

    if (res.exitCode !== 0) {
      const failed: UpdateStatus = {
        status: "error",
        message: `Failed to start rolling deploy: ${res.stderr || "unknown error"}`,
        startedAt,
        completedAt: new Date().toISOString(),
      };
      updateStatus = failed;
      writeUpdateStatusFile(failed);
    }
  } catch (err) {
    const failed: UpdateStatus = {
      status: "error",
      message: `Failed to start rolling deploy: ${err instanceof Error ? err.message : String(err)}`,
      startedAt,
      completedAt: new Date().toISOString(),
    };
    updateStatus = failed;
    writeUpdateStatusFile(failed);
  }
}

/**
 * Handle /api/system/* requests
 */
export async function handleSystemApi(
  request: Request,
  path: string
): Promise<Response | null> {
  if (!path.startsWith("/api/system")) {
    return null;
  }

  const method = request.method;
  const subPath = path.replace("/api/system", "");

  // GET /api/system/version - Get version info
  if (method === "GET" && subPath === "/version") {
    const version = await getVersionInfo();
    return Response.json(version);
  }

  // All other system endpoints require auth
  const authResponse = requireAuth(request);
  if (authResponse) {
    return authResponse;
  }

  // GET /api/system/updates - Check for updates
  if (method === "GET" && subPath === "/updates") {
    const updates = await checkForUpdates();
    return Response.json(updates);
  }

  // GET /api/system/update-status - Get current update status
  if (method === "GET" && subPath === "/update-status") {
    // The shared file is authoritative — the detached job writes it, and it
    // outlives the server restart that in-memory status does not.
    return Response.json(readUpdateStatusFile() ?? updateStatus);
  }

  // POST /api/system/update - Trigger update
  if (method === "POST" && subPath === "/update") {
    const current = readUpdateStatusFile() ?? updateStatus;
    if (isUpdateInProgress(current)) {
      return Response.json(
        { error: "Update already in progress" },
        { status: 409 }
      );
    }

    // Start update in background
    performRollingUpdate().catch(() => {});

    return Response.json({
      success: true,
      message: "Update started",
      status: updateStatus,
    });
  }

  return null;
}
