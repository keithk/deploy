// ABOUTME: Settings page component for admin configuration
// ABOUTME: Allows setting primary site for root domain and GitHub token

import { showToast } from './toast.js';
import { showConfirm } from './confirm-dialog.js';

interface Site {
  id: string;
  name: string;
  status: string;
}

interface Settings {
  domain?: string;
  github_configured?: boolean;
  database_configured?: boolean;
  database_server?: string | null;
  primary_site?: string | null;
  build_nice_level?: number;
  build_io_class?: "idle" | "best-effort" | "realtime";
  build_max_parallelism?: number;
  sleep_enabled_default?: boolean;
  sleep_after_minutes_default?: number;
}

interface ApiToken {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

interface VersionInfo {
  commit: string;
  branch: string;
  date: string;
  remote?: string;
}

interface UpdateInfo {
  updateAvailable: boolean;
  currentCommit: string;
  latestCommit: string;
  commitsBehind: number;
}

interface UpdateStatus {
  status: "idle" | "updating" | "success" | "error";
  message?: string;
  startedAt?: string;
  completedAt?: string;
}

class DeploySettings extends HTMLElement {
  private settings: Settings = {};
  private sites: Site[] = [];
  private loading = true;
  private saving = false;
  private apiTokens: ApiToken[] = [];
  // Value of the token just created; the server never returns it again
  private createdToken: { name: string; token: string } | null = null;
  private version: VersionInfo | null = null;
  private updateInfo: UpdateInfo | null = null;
  private updateStatus: UpdateStatus = { status: "idle" };
  private checkingUpdates = false;
  private pollTimer: number | null = null;

  connectedCallback() {
    this.render();
    this.loadData();
  }

  disconnectedCallback() {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async loadData() {
    try {
      const [settingsRes, sitesRes, versionRes, tokensRes] = await Promise.all([
        fetch("/api/settings"),
        fetch("/api/sites"),
        fetch("/api/system/version"),
        fetch("/api/tokens"),
      ]);

      if (settingsRes.ok) {
        this.settings = await settingsRes.json();
      }
      if (sitesRes.ok) {
        this.sites = await sitesRes.json();
      }
      if (versionRes.ok) {
        this.version = await versionRes.json();
      }
      if (tokensRes.ok) {
        this.apiTokens = await tokensRes.json();
      }
    } catch (error) {
      console.error("Failed to load data:", error);
    } finally {
      this.loading = false;
      if (this.isConnected) {
        this.render();
      }
    }
  }

  async checkForUpdates() {
    this.checkingUpdates = true;
    this.render();

    try {
      const response = await fetch("/api/system/updates", {
        credentials: "include",
      });
      if (response.ok) {
        this.updateInfo = await response.json();
      }
    } catch (error) {
      console.error("Failed to check for updates:", error);
    } finally {
      this.checkingUpdates = false;
      if (this.isConnected) {
        this.render();
      }
    }
  }

  async triggerUpdate() {
    const confirmed = await showConfirm(
      'System Update',
      'This will update the server to the latest version. The update uses rolling restarts for zero downtime. Continue?'
    );
    if (!confirmed) return;

    try {
      const response = await fetch("/api/system/update", {
        method: "POST",
        credentials: "include",
      });

      if (response.ok) {
        this.updateStatus = {
          status: "updating",
          message: "Starting update...",
        };
        this.render();
        this.pollUpdateStatus();
      } else {
        const error = await response.json();
        showToast(`Failed to start update: ${error.error || error.message || "Unknown error"}`, 'error');
      }
    } catch (error) {
      console.error("Failed to trigger update:", error);
      showToast("Failed to start update", 'error');
    }
  }

  async pollUpdateStatus() {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }

    const poll = async () => {
      this.pollTimer = null;
      if (!this.isConnected) return;

      try {
        const response = await fetch("/api/system/update-status", {
          credentials: "include",
        });
        if (!this.isConnected) return;

        if (response.ok) {
          this.updateStatus = await response.json();
          this.render();

          if (this.updateStatus.status === "updating") {
            this.pollTimer = window.setTimeout(poll, 2000);
          } else if (this.updateStatus.status === "success") {
            // Reload version info after successful update
            const versionRes = await fetch("/api/system/version");
            if (!this.isConnected) return;
            if (versionRes.ok) {
              this.version = await versionRes.json();
            }
            this.updateInfo = null;
            this.render();
          }
        }
      } catch (error) {
        // Server might be restarting, keep polling while mounted
        if (this.isConnected) {
          this.pollTimer = window.setTimeout(poll, 3000);
        }
      }
    };

    poll();
  }

  async savePrimarySite(siteId: string | null) {
    this.saving = true;
    this.render();

    try {
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ primary_site: siteId }),
      });

      if (response.ok) {
        this.settings.primary_site = siteId;
      }
    } catch (error) {
      console.error("Failed to save primary site:", error);
    } finally {
      this.saving = false;
      this.render();
    }
  }

  async saveDomain(domain: string) {
    this.saving = true;
    this.render();

    try {
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ domain }),
      });

      if (response.ok) {
        const result = await response.json();
        this.settings.domain = domain;

        if (result.caddy_updated) {
          showToast(`Domain saved. ${result.caddy_updated}`, 'success');
        } else {
          showToast("Domain saved.", 'success');
        }
      } else {
        showToast("Failed to save domain. Please try again.", 'error');
      }
    } catch (error) {
      console.error("Failed to save domain:", error);
      showToast("Failed to save domain. Please try again.", 'error');
    } finally {
      this.saving = false;
      this.render();
    }
  }

  async saveBuildSettings(settings: Partial<Settings>) {
    this.saving = true;
    this.render();

    try {
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(settings),
      });

      if (response.ok) {
        const result = await response.json();
        this.settings.build_nice_level = result.build_nice_level;
        this.settings.build_io_class = result.build_io_class;
        this.settings.build_max_parallelism = result.build_max_parallelism;
      } else {
        showToast("Failed to save build settings. Please try again.", 'error');
      }
    } catch (error) {
      console.error("Failed to save build settings:", error);
      showToast("Failed to save build settings. Please try again.", 'error');
    } finally {
      this.saving = false;
      this.render();
    }
  }

  async saveDatabaseUrl(url: string) {
    this.saving = true;
    this.render();

    try {
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ database_url: url }),
      });

      if (response.ok) {
        const result = await response.json();
        this.settings.database_configured = result.database_configured;
        this.settings.database_server = result.database_server;
        showToast(url ? "Database server saved." : "Database server cleared.", 'success');
      } else {
        const body = await response.json().catch(() => ({}));
        showToast(body.error || "Failed to save database server.", 'error');
      }
    } catch (error) {
      console.error("Failed to save database server:", error);
      showToast("Failed to save database server.", 'error');
    } finally {
      this.saving = false;
      this.render();
    }
  }

  async clearDatabaseUrl() {
    const confirmed = await showConfirm(
      'Clear Database Server',
      'Sites with attached databases keep their DATABASE_URL, but no new databases can be attached until a server is registered again.'
    );
    if (!confirmed) return;
    await this.saveDatabaseUrl("");
  }

  async saveGitHubToken(token: string) {
    this.saving = true;
    this.render();

    try {
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ github_token: token }),
      });

      if (response.ok) {
        const result = await response.json();
        this.settings.github_configured = result.github_configured;
        showToast(
          token ? "GitHub token saved." : "GitHub token cleared.",
          'success'
        );
      } else {
        showToast("Failed to save GitHub token. Please try again.", 'error');
      }
    } catch (error) {
      console.error("Failed to save GitHub token:", error);
      showToast("Failed to save GitHub token. Please try again.", 'error');
    } finally {
      this.saving = false;
      this.render();
    }
  }

  async clearGitHubToken() {
    const confirmed = await showConfirm(
      'Clear GitHub Token',
      'Remove the stored GitHub token? Private repository access and webhook management will stop working until a new token is added.'
    );
    if (!confirmed) return;
    await this.saveGitHubToken("");
  }

  async createApiToken(name: string) {
    this.saving = true;
    this.render();

    try {
      const response = await fetch("/api/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ name }),
      });

      if (response.ok) {
        const { token, ...info } = await response.json();
        this.apiTokens = [info, ...this.apiTokens];
        this.createdToken = { name: info.name, token };
      } else {
        const result = await response.json().catch(() => null);
        showToast(result?.error || "Failed to create API token.", 'error');
      }
    } catch (error) {
      console.error("Failed to create API token:", error);
      showToast("Failed to create API token.", 'error');
    } finally {
      this.saving = false;
      this.render();
    }
  }

  async revokeApiToken(id: string) {
    const token = this.apiTokens.find((t) => t.id === id);
    if (!token) return;

    const confirmed = await showConfirm(
      'Revoke API Token',
      `Revoke "${token.name}"? Anything using this token stops working right away.`
    );
    if (!confirmed) return;

    this.saving = true;
    this.render();

    try {
      const response = await fetch(`/api/tokens/${encodeURIComponent(id)}`, {
        method: "DELETE",
        credentials: "include",
      });

      if (response.ok) {
        this.apiTokens = this.apiTokens.filter((t) => t.id !== id);
        showToast("API token revoked.", 'success');
      } else {
        showToast("Failed to revoke API token.", 'error');
      }
    } catch (error) {
      console.error("Failed to revoke API token:", error);
      showToast("Failed to revoke API token.", 'error');
    } finally {
      this.saving = false;
      this.render();
    }
  }

  async copyCreatedToken() {
    if (!this.createdToken) return;
    try {
      await navigator.clipboard.writeText(this.createdToken.token);
      showToast("Token copied.", 'success');
    } catch {
      showToast("Couldn't copy. Select the token and copy it by hand.", 'error');
    }
  }

  renderApiTokens(): string {
    const created = this.createdToken;
    return `
      <div class="settings-section">
        <h3 class="settings-section-title">API Tokens</h3>
        <p class="text-muted mb-4">
          Tokens let the MCP server and scripts use the API without a dashboard login.
          They don't expire; revoke one to turn it off.
        </p>
        ${
          created
            ? `
          <div class="token-created">
            <p>
              <strong>${escapeHtml(created.name)}</strong> is ready.
              Copy it now; it won't be shown again.
            </p>
            <div class="domain-input-row">
              <input
                type="text"
                id="created-token-value"
                class="form-input token-value"
                value="${escapeHtml(created.token)}"
                aria-label="New API token"
                readonly
              >
              <button id="copy-created-token-btn" class="btn btn-primary">Copy</button>
              <button id="dismiss-created-token-btn" class="btn">Done</button>
            </div>
          </div>
        `
            : ""
        }
        <form id="create-token-form" class="domain-input-row">
          <input
            type="text"
            id="token-name-input"
            class="form-input"
            placeholder="What will use it? (e.g. Claude MCP on laptop)"
            aria-label="Token name"
            maxlength="100"
            autocomplete="off"
            required
            ${this.saving ? "disabled" : ""}
          >
          <button type="submit" class="btn btn-primary" ${
            this.saving ? "disabled" : ""
          }>
            Create token
          </button>
        </form>
        ${
          this.apiTokens.length > 0
            ? `
          <ul class="token-list">
            ${this.apiTokens
              .map(
                (token) => `
              <li class="token-row">
                <div>
                  <div class="token-name">${escapeHtml(token.name)}</div>
                  <div class="form-hint">
                    Created ${new Date(token.created_at).toLocaleDateString()},
                    ${
                      token.last_used_at
                        ? `last used ${new Date(token.last_used_at).toLocaleString()}`
                        : "never used"
                    }
                  </div>
                </div>
                <button class="btn revoke-token-btn" data-token-id="${escapeHtml(token.id)}" ${
                  this.saving ? "disabled" : ""
                }>Revoke</button>
              </li>
            `
              )
              .join("")}
          </ul>
        `
            : ""
        }
      </div>
    `;
  }

  async saveSleepSetting(key: string, value: string | boolean | number) {
    this.saving = true;
    this.render();

    try {
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ [key]: value }),
      });

      if (response.ok) {
        const result = await response.json();
        this.settings.sleep_enabled_default = result.sleep_enabled_default;
        this.settings.sleep_after_minutes_default = result.sleep_after_minutes_default;
      } else {
        showToast(`Failed to save setting. Please try again.`, 'error');
      }
    } catch (error) {
      console.error(`Failed to save ${key}:`, error);
      showToast(`Failed to save setting. Please try again.`, 'error');
    } finally {
      this.saving = false;
      this.render();
    }
  }

  render() {
    if (this.loading) {
      this.innerHTML = `
        <div class="empty-state">
          <p>Loading settings...</p>
        </div>
      `;
      return;
    }

    const runningSites = this.sites.filter((s) => s.status === "running");

    this.innerHTML = `
      <div class="page-header">
        <h1 class="page-title">Settings</h1>
      </div>

      <div class="settings-section">
        <h3 class="settings-section-title">Domain</h3>
        <p class="text-muted mb-4">
          The root domain for your deploy instance (e.g., keith.is, example.com)
        </p>
        <div class="domain-input-row">
          <input
            type="text"
            id="domain-input"
            class="form-input"
            value="${this.settings.domain || ""}"
            placeholder="example.com"
            ${this.saving ? "disabled" : ""}
          >
          <button id="save-domain-btn" class="btn btn-primary" ${
            this.saving ? "disabled" : ""
          }>
            Save
          </button>
        </div>
      </div>

      <div class="settings-section">
        <h3 class="settings-section-title">Primary Site</h3>
        <p class="text-muted mb-4">
          Select which site to serve at the root domain (${
            this.settings.domain || "your domain"
          }).
        </p>

        <div class="form-radio-group">
          <label class="form-radio">
            <input
              type="radio"
              name="primary_site"
              value=""
              ${!this.settings.primary_site ? "checked" : ""}
              ${this.saving ? "disabled" : ""}
            >
            <span>None (show placeholder page)</span>
          </label>
          ${runningSites
            .map(
              (site) => `
            <label class="form-radio">
              <input
                type="radio"
                name="primary_site"
                value="${site.id}"
                ${this.settings.primary_site === site.id ? "checked" : ""}
                ${this.saving ? "disabled" : ""}
              >
              <span>${site.name}</span>
            </label>
          `
            )
            .join("")}
        </div>

        ${
          runningSites.length === 0
            ? `
          <p class="text-muted mt-4" style="font-style: italic;">
            No running sites available. Deploy a site first.
          </p>
        `
            : ""
        }
      </div>

      <div class="settings-section">
        <h3 class="settings-section-title">GitHub Integration</h3>
        <p class="text-muted mb-4">
          ${
            this.settings.github_configured
              ? "GitHub token is configured for private repository access. Enter a new token to replace it."
              : "Enter a GitHub personal access token to enable private repository access."
          }
        </p>
        <div class="domain-input-row">
          <input
            type="password"
            id="github-token-input"
            class="form-input"
            value=""
            placeholder="${this.settings.github_configured ? "••••••••••• (configured)" : "ghp_..."}"
            autocomplete="off"
            ${this.saving ? "disabled" : ""}
          >
          <button id="save-github-token-btn" class="btn btn-primary" ${
            this.saving ? "disabled" : ""
          }>
            Save
          </button>
          ${
            this.settings.github_configured
              ? `<button id="clear-github-token-btn" class="btn" ${
                  this.saving ? "disabled" : ""
                }>Clear</button>`
              : ""
          }
        </div>
      </div>

      <div class="settings-section">
        <h3 class="settings-section-title">Database Server</h3>
        <p class="text-muted mb-4">
          ${
            this.settings.database_configured
              ? `Sites can attach a Postgres database on <code>${this.settings.database_server ?? "the registered server"}</code>. Enter a new admin connection string to replace it.`
              : "Enter the admin connection string of a Postgres server (a managed database works well). Each site that attaches a database gets its own database and role there."
          }
        </p>
        <div class="domain-input-row">
          <input
            type="password"
            id="database-url-input"
            class="form-input"
            value=""
            placeholder="${this.settings.database_configured ? "••••••••••• (configured)" : "postgres://admin:password@host:5432/defaultdb?sslmode=require"}"
            autocomplete="off"
            ${this.saving ? "disabled" : ""}
          >
          <button id="save-database-url-btn" class="btn btn-primary" ${
            this.saving ? "disabled" : ""
          }>
            Save
          </button>
          ${
            this.settings.database_configured
              ? `<button id="clear-database-url-btn" class="btn" ${
                  this.saving ? "disabled" : ""
                }>Clear</button>`
              : ""
          }
        </div>
      </div>

      ${this.renderApiTokens()}

      <div class="settings-section">
        <h3 class="settings-section-title">Build Resources</h3>
        <p class="text-muted mb-4">
          Control how much system resources builds consume. Lower values = less resource usage but slower builds.
        </p>

        <div class="build-settings-grid">
          <div class="form-group">
            <label class="form-label" for="build-nice-level">
              CPU Priority (nice level)
              <span class="form-hint">0 = highest priority, 19 = lowest</span>
            </label>
            <input
              type="range"
              id="build-nice-level"
              class="form-range"
              min="0"
              max="19"
              value="${this.settings.build_nice_level ?? 10}"
              ${this.saving ? "disabled" : ""}
            >
            <span class="range-value">${
              this.settings.build_nice_level ?? 10
            }</span>
          </div>

          <div class="form-group">
            <label class="form-label" for="build-io-class">
              I/O Priority
              <span class="form-hint">Controls disk access priority during builds</span>
            </label>
            <select id="build-io-class" class="form-select" ${
              this.saving ? "disabled" : ""
            }>
              <option value="idle" ${
                this.settings.build_io_class === "idle" ? "selected" : ""
              }>
                Idle (lowest - only when system idle)
              </option>
              <option value="best-effort" ${
                this.settings.build_io_class === "best-effort" ? "selected" : ""
              }>
                Best Effort (normal priority)
              </option>
              <option value="realtime" ${
                this.settings.build_io_class === "realtime" ? "selected" : ""
              }>
                Realtime (highest - not recommended)
              </option>
            </select>
          </div>

          <div class="form-group">
            <label class="form-label" for="build-parallelism">
              Build Parallelism
              <span class="form-hint">Max concurrent build operations (1-16)</span>
            </label>
            <input
              type="range"
              id="build-parallelism"
              class="form-range"
              min="1"
              max="8"
              value="${this.settings.build_max_parallelism ?? 2}"
              ${this.saving ? "disabled" : ""}
            >
            <span class="range-value">${
              this.settings.build_max_parallelism ?? 2
            }</span>
          </div>
        </div>

        <button id="save-build-settings-btn" class="btn btn-primary mt-4" ${
          this.saving ? "disabled" : ""
        }>
          Save Build Settings
        </button>
      </div>

      <div class="settings-section">
        <h3 class="settings-section-title">Sleep / Wake</h3>
        <p class="text-muted mb-4">
          Sleeping sites stop their container after a period of inactivity and wake automatically on the next request.
        </p>

        <label class="form-checkbox">
          <input
            type="checkbox"
            id="sleep-default-checkbox"
            ${this.settings.sleep_enabled_default ? "checked" : ""}
            ${this.saving ? "disabled" : ""}
          >
          <span>Enable sleep by default for new sites</span>
        </label>

        <div class="form-group mt-4">
          <label class="form-label" for="sleep-default-threshold">
            Default sleep after
            <span class="form-hint">How long a site must be idle before sleeping</span>
          </label>
          <select id="sleep-default-threshold" class="form-select" ${
            this.saving ? "disabled" : ""
          }>
            <option value="5" ${
              this.settings.sleep_after_minutes_default === 5 ? "selected" : ""
            }>5 minutes</option>
            <option value="30" ${
              !this.settings.sleep_after_minutes_default || this.settings.sleep_after_minutes_default === 30 ? "selected" : ""
            }>30 minutes</option>
            <option value="60" ${
              this.settings.sleep_after_minutes_default === 60 ? "selected" : ""
            }>1 hour</option>
          </select>
        </div>
      </div>

      <div class="settings-section">
        <h3 class="settings-section-title">System Updates</h3>
        <p class="text-muted mb-4">
          ${
            this.version
              ? `Current version: <code>${this.version.commit}</code> (${
                  this.version.branch
                }) - ${new Date(this.version.date).toLocaleDateString()}`
              : "Loading version info..."
          }
        </p>

        ${
          this.updateStatus.status === "updating"
            ? `
          <div class="update-progress">
            <div class="update-spinner"></div>
            <span>${this.updateStatus.message || "Updating..."}</span>
          </div>
        `
            : this.updateStatus.status === "success"
            ? `
          <div class="update-success">
            Update completed successfully!
          </div>
        `
            : this.updateStatus.status === "error"
            ? `
          <div class="update-error">
            Update failed: ${this.updateStatus.message}
          </div>
        `
            : ""
        }

        ${
          this.updateInfo
            ? `
          ${
            this.updateInfo.updateAvailable
              ? `
            <div class="update-available">
              <strong>Update available!</strong>
              ${this.updateInfo.commitsBehind} commit${
                  this.updateInfo.commitsBehind > 1 ? "s" : ""
                } behind
              (${this.updateInfo.currentCommit} -> ${
                  this.updateInfo.latestCommit
                })
            </div>
          `
              : `
            <p class="text-muted">You're running the latest version.</p>
          `
          }
        `
            : ""
        }

        <div class="update-actions mt-4">
          <button id="check-updates-btn" class="btn" ${
            this.checkingUpdates || this.updateStatus.status === "updating"
              ? "disabled"
              : ""
          }>
            ${this.checkingUpdates ? "Checking..." : "Check for Updates"}
          </button>
          ${
            this.updateInfo?.updateAvailable
              ? `
            <button id="update-btn" class="btn btn-primary" ${
              this.updateStatus.status === "updating" ? "disabled" : ""
            }>
              Update Now
            </button>
          `
              : ""
          }
        </div>
      </div>

      <style>
        .domain-input-row {
          display: flex;
          gap: var(--space-3);
        }
        .domain-input-row .form-input {
          flex: 1;
        }
        .token-created {
          padding: var(--space-3);
          border: 1px solid var(--border);
          margin-bottom: var(--space-4);
          display: grid;
          gap: var(--space-3);
        }
        .token-value {
          font-family: var(--font-mono);
        }
        .token-list {
          list-style: none;
          padding: 0;
          margin: var(--space-4) 0 0;
        }
        .token-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: var(--space-3);
          padding: var(--space-3) 0;
          border-top: 1px solid var(--border);
        }
        .token-name {
          font-weight: 500;
        }
        .build-settings-grid {
          display: grid;
          gap: var(--space-4);
        }
        .form-group {
          display: flex;
          flex-direction: column;
          gap: var(--space-2);
        }
        .form-label {
          font-weight: 500;
          display: flex;
          flex-direction: column;
          gap: var(--space-1);
        }
        .form-hint {
          font-weight: 400;
          font-size: 0.85em;
          color: var(--muted);
        }
        .form-range {
          width: 100%;
          max-width: 300px;
        }
        .range-value {
          font-family: var(--font-mono);
          font-size: 0.9em;
          color: var(--muted);
        }
        .form-select {
          padding: var(--space-2) var(--space-3);
          border: 1px solid var(--border);
          background: var(--bg);
          font-size: 1rem;
          max-width: 300px;
        }
        .mt-4 {
          margin-top: var(--space-4);
        }
        .update-actions {
          display: flex;
          gap: var(--space-3);
        }
        .update-available {
          padding: var(--space-3);
          background: color-mix(in oklch, var(--state-building) 10%, var(--bg));
          border: 1px solid var(--state-building);
          margin-bottom: var(--space-3);
        }
        .update-progress {
          display: flex;
          align-items: center;
          gap: var(--space-3);
          padding: var(--space-3);
          background: var(--surface);
          border: 1px solid var(--border);
          margin-bottom: var(--space-3);
        }
        .update-spinner {
          width: 20px;
          height: 20px;
          border: 2px solid var(--border);
          border-top-color: var(--text);
          border-radius: 50%;
          animation: spin 1s linear infinite;
        }
        @keyframes spin {
          to { transform: rotate(360deg); }
        }
        .update-success {
          padding: var(--space-3);
          background: color-mix(in oklch, var(--state-running) 10%, var(--bg));
          border: 1px solid var(--state-running);
          margin-bottom: var(--space-3);
          color: var(--state-running);
        }
        .update-error {
          padding: var(--space-3);
          background: color-mix(in oklch, var(--state-error) 8%, var(--bg));
          border: 1px solid var(--state-error);
          margin-bottom: var(--space-3);
          color: var(--state-error);
        }
        code {
          font-family: var(--font-mono);
          background: var(--surface);
          padding: 2px 6px;
        }
      </style>
    `;

    // Add event listeners
    const radios = this.querySelectorAll('input[name="primary_site"]');
    radios.forEach((radio) => {
      radio.addEventListener("change", (e) => {
        const target = e.target as HTMLInputElement;
        const value = target.value || null;
        this.savePrimarySite(value);
      });
    });

    this.querySelector("#save-domain-btn")?.addEventListener("click", () => {
      const input = this.querySelector("#domain-input") as HTMLInputElement;
      if (input?.value) {
        this.saveDomain(input.value);
      }
    });

    this.querySelector("#save-github-token-btn")?.addEventListener("click", () => {
      const input = this.querySelector("#github-token-input") as HTMLInputElement;
      const value = input?.value.trim();
      if (value) {
        this.saveGitHubToken(value);
      } else {
        showToast("Enter a token to save.", 'error');
      }
    });

    this.querySelector("#clear-github-token-btn")?.addEventListener("click", () => {
      this.clearGitHubToken();
    });

    this.querySelector("#create-token-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = this.querySelector("#token-name-input") as HTMLInputElement;
      const name = input?.value.trim();
      if (name) {
        this.createApiToken(name);
      } else {
        showToast("Name the token so you can tell it apart later.", 'error');
      }
    });

    this.querySelector("#copy-created-token-btn")?.addEventListener("click", () => {
      this.copyCreatedToken();
    });

    this.querySelector("#dismiss-created-token-btn")?.addEventListener("click", () => {
      this.createdToken = null;
      this.render();
    });

    this.querySelectorAll(".revoke-token-btn").forEach((button) => {
      button.addEventListener("click", () => {
        const id = (button as HTMLElement).dataset.tokenId;
        if (id) this.revokeApiToken(id);
      });
    });

    this.querySelector("#save-database-url-btn")?.addEventListener("click", () => {
      const input = this.querySelector("#database-url-input") as HTMLInputElement;
      const value = input?.value.trim();
      if (value) {
        this.saveDatabaseUrl(value);
      } else {
        showToast("Enter a connection string to save.", 'error');
      }
    });

    this.querySelector("#clear-database-url-btn")?.addEventListener("click", () => {
      this.clearDatabaseUrl();
    });

    // Build settings: update displayed value on range change
    const niceLevel = this.querySelector(
      "#build-nice-level"
    ) as HTMLInputElement;
    niceLevel?.addEventListener("input", () => {
      const valueSpan = niceLevel.nextElementSibling;
      if (valueSpan) valueSpan.textContent = niceLevel.value;
    });

    const parallelism = this.querySelector(
      "#build-parallelism"
    ) as HTMLInputElement;
    parallelism?.addEventListener("input", () => {
      const valueSpan = parallelism.nextElementSibling;
      if (valueSpan) valueSpan.textContent = parallelism.value;
    });

    // Save build settings button
    this.querySelector("#save-build-settings-btn")?.addEventListener(
      "click",
      () => {
        const niceInput = this.querySelector(
          "#build-nice-level"
        ) as HTMLInputElement;
        const ioSelect = this.querySelector(
          "#build-io-class"
        ) as HTMLSelectElement;
        const parallelismInput = this.querySelector(
          "#build-parallelism"
        ) as HTMLInputElement;

        this.saveBuildSettings({
          build_nice_level: parseInt(niceInput?.value || "10", 10),
          build_io_class: (ioSelect?.value ||
            "idle") as Settings["build_io_class"],
          build_max_parallelism: parseInt(parallelismInput?.value || "2", 10),
        });
      }
    );

    // Sleep settings
    this.querySelector("#sleep-default-checkbox")?.addEventListener(
      "change",
      (e) => {
        const checked = (e.target as HTMLInputElement).checked;
        this.saveSleepSetting("sleep_enabled_default", checked);
      }
    );

    this.querySelector("#sleep-default-threshold")?.addEventListener(
      "change",
      (e) => {
        const value = parseInt((e.target as HTMLSelectElement).value, 10);
        this.saveSleepSetting("sleep_after_minutes_default", value);
      }
    );

    // Update buttons
    this.querySelector("#check-updates-btn")?.addEventListener("click", () => {
      this.checkForUpdates();
    });

    this.querySelector("#update-btn")?.addEventListener("click", () => {
      this.triggerUpdate();
    });
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

customElements.define("deploy-settings", DeploySettings);
