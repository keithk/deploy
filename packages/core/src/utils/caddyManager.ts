// ABOUTME: Caddy server management utilities for writing config and reloading.
// ABOUTME: Provides functions to update Caddyfile and reload Caddy across dev/production.

import { mkdirSync, renameSync, rmSync } from "fs";
import { dirname, join } from "path";
import { generateCaddyfileContent, generateSimpleCaddyfile } from "./caddyfile";
import { debug, warn } from "./logging";

export interface CaddyConfig {
  domain: string;
  sitesDir?: string;
  port?: number;
  caddyfilePath?: string;
  useSimpleConfig?: boolean;
}

export interface CaddyResult {
  success: boolean;
  message: string;
  caddyfilePath?: string;
  reloaded?: boolean;
}

/**
 * Check if Caddy is installed
 */
export async function isCaddyInstalled(): Promise<boolean> {
  try {
    const proc = Bun.spawn(["which", "caddy"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

/**
 * Check if Caddy is running
 */
export async function isCaddyRunning(): Promise<boolean> {
  try {
    const proc = Bun.spawn(["pgrep", "-x", "caddy"], {
      stdio: ["ignore", "pipe", "ignore"],
    });

    const [output, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);

    return exitCode === 0 && output.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Check if systemd is available (indicates production Linux environment)
 */
export async function hasSystemd(): Promise<boolean> {
  try {
    const proc = Bun.spawn(["which", "systemctl"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

/**
 * Check if running in production environment
 */
export function isProductionEnvironment(): boolean {
  return process.platform === "linux" && process.env.NODE_ENV === "production";
}

/**
 * Get the default Caddyfile path based on environment
 */
export async function getDefaultCaddyfilePath(projectRoot?: string): Promise<string> {
  // In production Linux with systemd, use /etc/caddy/Caddyfile
  if (process.platform === "linux" && (await hasSystemd())) {
    return "/etc/caddy/Caddyfile";
  }
  // Otherwise use local config directory
  const root = projectRoot || process.cwd();
  return join(root, "config", "Caddyfile");
}

/**
 * Write Caddyfile content to disk atomically (write temp file, optionally
 * validate via `caddy validate`, then rename into place).
 */
export async function writeCaddyfile(
  content: string,
  path: string,
  options: { validate?: boolean } = {}
): Promise<CaddyResult> {
  const dir = dirname(path);
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}`;
  try {
    if (dir) {
      mkdirSync(dir, { recursive: true });
    }

    await Bun.write(tmpPath, content);

    if (options.validate && (await isCaddyInstalled())) {
      const proc = Bun.spawn(
        ["caddy", "adapt", "--config", tmpPath, "--adapter", "caddyfile"],
        { stdio: ["ignore", "ignore", "pipe"] }
      );
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) {
        rmSync(tmpPath, { force: true });
        return {
          success: false,
          message: `Caddyfile validation failed: ${stderr.trim()}`,
        };
      }
    }

    renameSync(tmpPath, path);

    return {
      success: true,
      message: `Caddyfile written to ${path}`,
      caddyfilePath: path,
    };
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    return {
      success: false,
      message: `Failed to write Caddyfile: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Reload Caddy configuration
 */
export async function reloadCaddy(caddyfilePath?: string): Promise<CaddyResult> {
  if (!(await isCaddyRunning())) {
    return {
      success: true,
      reloaded: false,
      message: "Caddy is not running, no reload needed",
    };
  }

  const configPath = caddyfilePath || (await getDefaultCaddyfilePath());

  // Use systemctl only when reloading the system Caddyfile on Linux
  if (
    process.platform === "linux" &&
    (await hasSystemd()) &&
    configPath === "/etc/caddy/Caddyfile"
  ) {
    return reloadCaddyProduction();
  }

  try {
    const proc = Bun.spawn(
      ["caddy", "reload", "--config", configPath, "--adapter", "caddyfile"],
      {
        stdio: ["ignore", "pipe", "pipe"],
      }
    );

    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (exitCode !== 0) {
      return {
        success: false,
        reloaded: false,
        message: `Caddy reload failed: ${stderr}`,
      };
    }

    return {
      success: true,
      reloaded: true,
      message: "Caddy configuration reloaded",
    };
  } catch (err) {
    return {
      success: false,
      reloaded: false,
      message: `Failed to reload Caddy: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Reload Caddy in production environment (via systemctl)
 */
export async function reloadCaddyProduction(): Promise<CaddyResult> {
  if (!(await hasSystemd())) {
    return {
      success: false,
      reloaded: false,
      message: "systemd not available, cannot reload production Caddy",
    };
  }

  try {
    const proc = Bun.spawn(["sudo", "systemctl", "reload", "caddy"], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (exitCode !== 0) {
      return {
        success: false,
        reloaded: false,
        message: `Production Caddy reload failed: ${stderr}`,
      };
    }

    return {
      success: true,
      reloaded: true,
      message: "Production Caddy configuration reloaded",
    };
  } catch (err) {
    return {
      success: false,
      reloaded: false,
      message: `Failed to reload production Caddy: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Generate, write, and reload Caddyfile in one operation
 */
export async function updateCaddyConfig(
  config: CaddyConfig
): Promise<CaddyResult> {
  const {
    domain,
    sitesDir = "./sites",
    port = 3000,
    caddyfilePath,
    useSimpleConfig = true,
  } = config;

  debug(`Updating Caddy config for domain: ${domain}`);

  // Generate Caddyfile content
  let content: string;
  try {
    if (useSimpleConfig) {
      content = generateSimpleCaddyfile(domain, port);
    } else {
      content = await generateCaddyfileContent(domain, sitesDir, {
        info: (msg) => debug(`Caddyfile: ${msg}`),
        warning: (msg) => warn(`Caddyfile: ${msg}`),
      });
    }
  } catch (err) {
    return {
      success: false,
      message: `Failed to generate Caddyfile: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Determine output path - use provided path or detect based on environment
  const outputPath = caddyfilePath || (await getDefaultCaddyfilePath());

  // Validate and write the Caddyfile atomically
  const writeResult = await writeCaddyfile(content, outputPath, { validate: true });
  if (!writeResult.success) {
    return writeResult;
  }

  // Reload Caddy if running
  const reloadResult = await reloadCaddy(outputPath);
  if (reloadResult.success && reloadResult.reloaded === false) {
    return {
      success: true,
      reloaded: false,
      message: `Caddyfile updated at ${outputPath}. Caddy not running, will use new config on next start.`,
      caddyfilePath: outputPath,
    };
  }

  if (!reloadResult.success) {
    return {
      success: false,
      reloaded: false,
      message: `Caddyfile written but reload failed: ${reloadResult.message}`,
      caddyfilePath: outputPath,
    };
  }

  return {
    success: true,
    reloaded: true,
    message: `Caddyfile updated and Caddy reloaded`,
    caddyfilePath: outputPath,
  };
}
