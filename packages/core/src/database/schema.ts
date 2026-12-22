// ABOUTME: Type definitions for the simplified database schema.
// ABOUTME: Defines interfaces for sites, actions, share links, logs, sessions, and settings.

/**
 * Represents a deployed site. Sources:
 *   - 'auto' / 'passthrough': git-based, built by railpack and run as a single container
 *   - 'compose': docker-compose file (paste or fetched URL); primary service exposed via subdomain
 */
export interface Site {
  id: string;
  name: string;           // subdomain
  git_url: string | null; // null for compose sites with no fetch provenance
  branch: string;         // default: main
  type: 'auto' | 'passthrough' | 'compose';
  visibility: 'public' | 'private';
  status: 'running' | 'stopped' | 'building' | 'error' | 'sleeping';
  container_id: string | null;
  port: number | null;
  env_vars: string;       // JSON, encrypted
  persistent_storage: number;  // SQLite boolean: 0 = false, 1 = true
  autodeploy: number;          // SQLite boolean: 0 = false, 1 = true
  created_at: string;
  last_deployed_at: string | null;
  sleep_enabled: number;              // SQLite boolean: 0 = false, 1 = true
  sleep_after_minutes: number | null; // null = use server default
  last_request_at: string | null;
  compose_yaml: string | null;        // raw compose file for type='compose'
  primary_service: string | null;     // service name to expose via subdomain
  primary_port: number | null;        // internal container port of primary service
  custom_domains: string;             // JSON array of custom domains (e.g., ["myapp.com"])
  build_sources: string;              // JSON array of BuildSource entries overlaid onto the build context
  database_name: string | null;       // Postgres database + role provisioned for this site, if attached
  database_url: string | null;        // encrypted connection string injected as DATABASE_URL; null when detached
  analytics_enabled: number;          // SQLite boolean: 0 = false, 1 = true
}

/** A named collection of sites that can be deployed together. */
export interface DeployGroup {
  id: string;
  name: string;
  created_at: string;
}

export interface DeployGroupWithSites extends DeployGroup {
  sites: Site[];
}

/**
 * A directory pulled into a site's build context before the image is built.
 *
 * `git` sources are cloned fresh on every deploy (private repos use the stored
 * GitHub token). `path` sources are copied from a directory on the server, which
 * keeps licensed or secret material out of git entirely.
 *
 * `dest` is always relative to the site checkout.
 */
export interface BuildSource {
  type: 'git' | 'path';
  source: string;   // git URL, or an absolute path on the server
  dest: string;     // relative path inside the site checkout
  branch?: string;  // git sources only; defaults to main
}

/**
 * Represents an action record from the database (scheduled task, webhook handler, or hook)
 */
export interface DbAction {
  id: string;
  name: string;
  type: 'scheduled' | 'webhook' | 'hook' | 'custom';
  site_id: string | null;
  schedule: string | null;
  hook_event: string | null;
  code: string | null;
  git_url: string | null;
  entry_path: string | null;
  enabled: number;  // SQLite stores as integer
  last_run_at: string | null;
  last_run_status: string | null;
  last_run_message: string | null;
}

/**
 * Represents a temporary share link for private site access
 */
export interface ShareLink {
  id: string;
  site_id: string;
  token: string;
  expires_at: string;
  created_at: string;
}

/**
 * Represents a log entry for builds, runtime, or actions
 */
export interface Log {
  id: string;
  site_id: string | null;
  action_id: string | null;
  type: 'build' | 'runtime' | 'action';
  content: string;
  timestamp: string;
}

/**
 * Represents an authenticated session
 */
export interface Session {
  id: string;
  token: string;
  created_at: string;
  expires_at: string;
}

/**
 * Represents a long-lived API token. Only the token's hash is stored.
 */
export interface ApiToken {
  id: string;
  name: string;
  token_hash: string;
  created_at: string;
  last_used_at: string | null;
}

/**
 * Represents a key-value setting
 */
export interface Settings {
  key: string;
  value: string;
}

/**
 * Represents a deployment record for tracking deployment history
 */
export interface Deployment {
  id: string;
  site_id: string;
  status: 'pending' | 'cloning' | 'building' | 'starting' | 'healthy' | 'switching' | 'completed' | 'failed' | 'rolled_back';
  started_at: string;
  completed_at: string | null;
  old_container_id: string | null;
  old_port: number | null;
  new_container_id: string | null;
  new_port: number | null;
  commit_sha: string | null;
  commit_message: string | null;
  error_message: string | null;
}

/**
 * Represents a single sampled metrics row for a running container.
 */
export interface ContainerMetric {
  id: string;
  site_id: string;
  recorded_at: string;
  cpu_pct: number;
  mem_bytes: number;
  mem_limit_bytes: number;
  net_rx_bytes: number;
  net_tx_bytes: number;
}

/**
 * Names of the timed phases inside a deployment, used by the deploy waterfall view.
 */
export type DeploymentStepName =
  | 'clone'
  | 'overlay'
  | 'build'
  | 'start'
  | 'health_check'
  | 'switch'
  | 'register_actions'
  | 'prepare'
  | 'pull';

/**
 * Represents a single timed phase of a deployment.
 */
export interface DeploymentStep {
  id: string;
  deployment_id: string;
  name: DeploymentStepName;
  status: 'running' | 'completed' | 'failed';
  started_at: string;
  completed_at: string | null;
  error_message: string | null;
}
