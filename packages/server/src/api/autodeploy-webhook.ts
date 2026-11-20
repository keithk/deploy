// ABOUTME: Webhook handler for GitHub autodeploy.
// ABOUTME: Receives push events, matches to sites by repo URL, and triggers rebuild.

import { createHmac, timingSafeEqual } from "crypto";
import { settingsModel, siteModel, info, warn } from "@keithk/deploy-core";
import { pullSite, deploySite } from "../services";

interface GitHubPushPayload {
  ref?: string;
  deleted?: boolean;
  repository?: {
    clone_url?: string;
    html_url?: string;
    url?: string;
  };
}

/**
 * Verify the GitHub webhook signature using constant-time comparison.
 */
function verifySignature(
  payload: string,
  signature: string | null,
  secret: string
): boolean {
  if (!signature) {
    return false;
  }

  const sig = signature.startsWith("sha256=")
    ? signature.substring(7)
    : signature;

  const hmac = createHmac("sha256", secret);
  hmac.update(payload);
  const digest = hmac.digest("hex");

  const sigBuf = Buffer.from(sig, "utf8");
  const digestBuf = Buffer.from(digest, "utf8");
  if (sigBuf.length !== digestBuf.length) {
    return false;
  }

  return timingSafeEqual(sigBuf, digestBuf);
}

/**
 * Handle POST /webhook/github for autodeploy
 */
export async function handleAutodeployWebhook(
  request: Request
): Promise<Response | null> {
  const url = new URL(request.url);

  // Only handle POST /webhook/github
  if (request.method !== "POST" || url.pathname !== "/webhook/github") {
    return null;
  }

  // Get webhook secret
  const secret = settingsModel.get("github_webhook_secret");
  if (!secret) {
    warn("Autodeploy webhook received but no webhook secret configured");
    return Response.json(
      { success: false, message: "Webhook secret not configured" },
      { status: 500 }
    );
  }

  // Read and parse body
  let rawBody: string;
  let payload: GitHubPushPayload;

  try {
    rawBody = await request.text();
    payload = JSON.parse(rawBody);
  } catch {
    return Response.json(
      { success: false, message: "Invalid JSON payload" },
      { status: 400 }
    );
  }

  // Verify signature before inspecting event contents
  const signature = request.headers.get("X-Hub-Signature-256");
  if (!verifySignature(rawBody, signature, secret)) {
    warn("Autodeploy webhook received with invalid signature");
    return Response.json(
      { success: false, message: "Invalid signature" },
      { status: 401 }
    );
  }

  // Check GitHub event header
  const event = request.headers.get("X-GitHub-Event")?.toLowerCase();
  if (event === "ping") {
    return Response.json({ success: true, message: "Pong" });
  }
  if (event && event !== "push") {
    return Response.json({
      success: true,
      message: `Event '${event}' ignored`,
    });
  }

  // Ignore branch deletions or non-branch refs (e.g. tags)
  if (payload.deleted) {
    return Response.json({
      success: true,
      message: "Branch deletion event ignored",
    });
  }
  if (payload.ref && !payload.ref.startsWith("refs/heads/")) {
    return Response.json({
      success: true,
      message: `Non-branch ref '${payload.ref}' ignored`,
    });
  }

  // Extract repository URL from payload
  const repoUrl =
    payload.repository?.clone_url ||
    payload.repository?.html_url ||
    payload.repository?.url;

  if (!repoUrl) {
    return Response.json(
      { success: false, message: "No repository URL in payload" },
      { status: 400 }
    );
  }

  // Find all matching sites for this repository (supports multi-site / multi-branch repos)
  const matchingSites =
    typeof siteModel.findAllByGitUrl === "function"
      ? siteModel.findAllByGitUrl(repoUrl)
      : (() => {
          const single = siteModel.findByGitUrl(repoUrl);
          return single ? [single] : [];
        })();

  if (matchingSites.length === 0) {
    info(`Autodeploy webhook: no site found for ${repoUrl}`);
    return Response.json(
      { success: false, message: "No site configured for this repository" },
      { status: 404 }
    );
  }

  const pushBranch = payload.ref?.replace("refs/heads/", "");
  const autodeploySites = matchingSites.filter((s) => s.autodeploy);
  if (autodeploySites.length === 0) {
    info(`Autodeploy webhook: autodeploy disabled for all sites on ${repoUrl}`);
    return Response.json(
      { success: false, message: "Autodeploy is disabled for this repository" },
      { status: 403 }
    );
  }

  const triggeredSites = autodeploySites.filter(
    (site) => !pushBranch || pushBranch === site.branch
  );

  if (triggeredSites.length === 0) {
    const tracked = autodeploySites.map((s) => `${s.name}:${s.branch}`).join(", ");
    info(
      `Autodeploy webhook: push to ${pushBranch} ignored (tracking ${tracked})`
    );
    return Response.json({
      success: true,
      message: `Push to ${pushBranch} ignored`,
    });
  }

  // Trigger pull + deploy asynchronously so GitHub's 10s webhook timeout is never exceeded
  for (const site of triggeredSites) {
    info(`Autodeploy triggered for ${site.name} from ${repoUrl} (${site.branch})`);
    (async () => {
      try {
        await pullSite(site.name, site.branch, site.git_url ?? undefined);
        const result = await deploySite(site.id);
        if (result.success) {
          info(`Autodeploy successful for ${site.name}`);
        } else {
          warn(`Autodeploy failed for ${site.name}: ${result.error}`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        warn(`Autodeploy error for ${site.name}: ${message}`);
      }
    })();
  }

  return Response.json(
    {
      success: true,
      message: `Autodeploy accepted for ${triggeredSites.map((s) => s.name).join(", ")}`,
      data: {
        sites: triggeredSites.map((s) => ({ site: s.name, branch: s.branch })),
      },
    },
    { status: 202 }
  );
}
