# Dial Up Deploy MCP Server

The Dial Up Deploy MCP (Model Context Protocol) server enables you to manage your deployed sites conversationally through Claude Code or any MCP-compatible client. Instead of logging into the dashboard, you can ask Claude to list your sites, redeploy them, check logs, set custom domains, and manage environment variables.

## Quick Start

### 1. Create an API Token

The MCP server authenticates to the admin API with an API token. Create one in the admin panel:

1. Open **Settings** in the admin panel (e.g. `https://admin.keith.is`) and find **API Tokens**.
2. Name the token after what will use it (e.g. "Claude MCP on laptop") and choose **Create token**.
3. Copy the token. It starts with `dpl_` and is shown only once; the server stores a hash of it.

API tokens don't expire. To rotate one, create a replacement, update your config, then **Revoke** the old one in the same list. The list shows when each token was last used.

### 2. Build the MCP Server

From the project root:

```bash
bun install
bun run build:mcp
```

The server will be built to `packages/mcp/dist/index.js`.

### 3. Register with Claude Code

Create or update `~/.claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "deploy": {
      "command": "bun",
      "args": [
        "/absolute/path/to/deploy/packages/mcp/dist/index.js"
      ],
      "env": {
        "API_URL": "https://admin.keith.is",
        "SESSION_TOKEN": "dpl_your-api-token-here"
      }
    }
  }
}
```

**Important:** Use absolute paths, not relative paths, for the `command` and `args`.

Then restart Claude Code. The MCP server will auto-connect.

### 4. Use It

In Claude Code, you can now ask:

- "List all my sites"
- "What's the status of the atmobb site?"
- "Redeploy the blog site"
- "Show me the last 100 build logs for fc"
- "Add atmobb.app as a custom domain on atmobb"
- "Set the NODE_ENV variable to production on the residency-three-readings site"
- "Get the current environment variables for my movie-camp site"

## Environment Variables

The MCP server requires two environment variables:

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `SESSION_TOKEN` | Yes | None | An API token from the admin panel. See "Create an API Token" above. |
| `API_URL` | No | `https://admin.keith.is` | The base URL of your admin API (without trailing slash). Use `http://localhost:3000` for local testing. |

## Tools Available

### list_sites

Lists all deployed sites with their status, visibility, type, and access URLs.

**Usage in Claude:**
> "List all my sites"

**Output example:**
```json
[
  {
    "name": "atmobb",
    "id": "site-abc123",
    "status": "running",
    "visibility": "public",
    "type": "compose",
    "url": "https://atmobb.app",
    "last_deployed": "2026-07-06T12:34:56Z",
    "created": "2026-01-15T08:00:00Z"
  },
  ...
]
```

### get_site_status

Retrieves detailed information about a specific site, including container ID, port, build status, and configuration.

**Parameters:**
- `site` (string, required): Site name (e.g., "atmobb") or site ID

**Usage in Claude:**
> "Show me the detailed status of atmobb"

**Output example:**
```json
{
  "name": "atmobb",
  "id": "site-abc123",
  "status": "running",
  "visibility": "public",
  "type": "compose",
  "git_url": null,
  "branch": "main",
  "container_id": "abc123def456",
  "port": 5000,
  "custom_domains": ["atmobb.app"],
  "urls": ["https://atmobb.app"],
  "created_at": "2026-01-15T08:00:00Z",
  "last_deployed_at": "2026-07-06T12:34:56Z",
  "last_request_at": "2026-07-06T14:22:10Z",
  "sleep_enabled": false,
  "sleep_after_minutes": null,
  "autodeploy": true,
  "persistent_storage": true
}
```

### redeploy_site

Triggers a fresh deployment of the specified site.

**Parameters:**
- `site` (string, required): Site name or ID

**Usage in Claude:**
> "Redeploy the atmobb site"

**Output:**
```json
{
  "message": "Deployment triggered",
  "site_id": "site-abc123"
}
```

The deployment runs in the background. Check logs with the `get_logs` tool to monitor progress.

### get_logs

Retrieves build or runtime logs for a site. Build logs are stored in the database; runtime logs come directly from the Docker container.

**Parameters:**
- `site` (string, required): Site name or ID
- `type` (string, optional): "build" or "runtime" (defaults to both)
- `limit` (number, optional): Number of lines to retrieve (default: 50)

**Usage in Claude:**
> "Show me the last 100 build logs for the atmobb site"
> "Get runtime logs for fc"

**Output example:**
```json
[
  {
    "id": "build-1",
    "content": "Cloning repository...",
    "timestamp": "2026-07-06T12:34:00Z",
    "type": "build"
  },
  {
    "id": "build-2",
    "content": "Building Docker image...",
    "timestamp": "2026-07-06T12:35:00Z",
    "type": "build"
  },
  ...
]
```

### set_custom_domains

Sets the full list of custom domains for a site, replacing any existing ones. Once set, Deploy's on-demand TLS will automatically request certificates for the domains (if enabled). The domains will resolve to the site's container.

**Parameters:**
- `site` (string, required): Site name or ID
- `domains` (array of strings, required): Custom domains (e.g., `["atmobb.app", "hv.atmobb.app"]`), or an empty array to remove all

**Prerequisites:**
- Each domain must be DNS-pointed to your Deploy server (via A record or CNAME)
- If on-demand TLS is enabled, certificates are automatic
- If on-demand TLS is disabled, manually add each domain to your Caddyfile

**Usage in Claude:**
> "Add atmobb.app and hv.atmobb.app as custom domains on atmobb"
> "Remove all custom domains from the blog site"

**Output example:**
```json
{
  "message": "Custom domains updated",
  "custom_domains": ["atmobb.app", "hv.atmobb.app"],
  "urls": ["https://atmobb.app", "https://hv.atmobb.app"]
}
```

### manage_database

Manages a site's Postgres database on the server registered under Settings → Database Server.

**Parameters:**
- `site` (string, required): Site name or ID
- `action` (string, required): `"attach"` creates the database and role (or rotates the password) and injects `DATABASE_URL` on the next deploy; `"detach"` stops injecting it but keeps the data; `"drop"` deletes the database and its data permanently

**Usage in Claude:**
> "Attach a database to the blog site"
> "Drop the database on the staging site"

**Output example:**
```json
{
  "message": "Database attached. DATABASE_URL is injected on the next deploy.",
  "database_name": "site_blog"
}
```

### manage_env_vars

Gets or sets environment variables for a site. Environment variables are stored per-site and merged with system variables (like `PORT`) at build/runtime. They are passed to the build as BuildKit secrets as well as to the running container.

**Parameters:**
- `site` (string, required): Site name or ID
- `action` (string, required): "get" or "set"
- `vars` (object, optional): When `action="set"`, provide a JSON object with KEY/VALUE pairs

**Usage in Claude (get):**
> "Show me the environment variables for atmobb"

**Output example:**
```json
{
  "user": {
    "NODE_ENV": "production",
    "API_KEY": "secret123"
  },
  "system": {
    "PORT": "5000",
    "DATA_DIR": "/data"
  },
  "note": "System vars are set automatically. User vars take effect on next build/redeploy."
}
```

**Usage in Claude (set):**
> "Set NODE_ENV to production and LOG_LEVEL to debug on the blog site"

**Example request (conceptually):**
```
action: "set"
vars: {
  "NODE_ENV": "production",
  "LOG_LEVEL": "debug"
}
```

**Output:**
```json
{
  "message": "Environment variables updated",
  "env_vars": {
    "NODE_ENV": "production",
    "LOG_LEVEL": "debug"
  },
  "note": "Changes take effect on next build/redeploy"
}
```

**Important:** Environment variable changes do NOT trigger an automatic redeploy. After setting vars, ask Claude to "Redeploy the [site] site" to apply them.

### manage_build_sources

Gets or replaces the directories copied into a site's build context before it builds. See [Build Sources](build-sources.md) for the full picture.

**Parameters:**
- `site` (string, required): Site name or ID
- `action` (string, required): "get" or "set"
- `build_sources` (array, optional): When `action="set"`, the full replacement list. Each entry has `type` ("git" or "path"), `source` (git URL or absolute server path), `dest` (relative path inside the checkout), and optionally `branch` for git sources.

**Usage in Claude (get):**
> "What build sources does atmobb have?"

**Usage in Claude (set):**
> "On atmobb, build in the private avatar plugin repo at vendor/avatar-plugin and /srv/atmobb-avatar-assets at vendor/avatar-assets"

**Output:**
```json
{
  "message": "Build sources updated. They take effect on the next deploy.",
  "build_sources": [
    { "type": "git", "source": "https://github.com/keithk/atmobb-avatar-plugin.git", "dest": "vendor/avatar-plugin" },
    { "type": "path", "source": "/srv/atmobb-avatar-assets", "dest": "vendor/avatar-assets" }
  ]
}
```

**Important:** Setting replaces the whole list — send the complete set, not just additions. Changes apply on the next deploy.

## Troubleshooting

### "Unauthorized" errors

1. Verify the `SESSION_TOKEN` env var is set correctly in `claude_desktop_config.json`
2. Check that the token is still listed under **Settings → API Tokens** in the admin panel. A revoked token stops working right away.
3. If the value is a dashboard session token rather than a `dpl_` API token, it expired after 7 days. Create an API token instead (see "Create an API Token")

### "Site not found"

The MCP server resolves site names to IDs by querying all sites. If it can't find a site by name, verify:
1. The site exists: "List all my sites"
2. The site name is correct (case-sensitive)
3. You have API access to the site (it should be listed even if private)

### "Network error" or connection fails

1. Verify the `API_URL` env var is correct (defaults to `https://admin.keith.is`)
2. If using a non-HTTPS URL (e.g., localhost), ensure your MCP client accepts it
3. Check that the deploy server is running: `systemctl status deploy.service`
4. Verify network connectivity: `curl https://admin.keith.is/api/sites?token=your-token`

### MCP server doesn't appear in Claude Code

1. Check that Claude Code has been restarted after updating the config
2. Verify the `command` and `args` paths are absolute and correct:
   ```bash
   bun /absolute/path/to/packages/mcp/dist/index.js
   # Should print: "[Deploy MCP] Server started. Connected to API at: ..."
   ```
3. Check Claude Code's logs (usually in `~/.claude/logs/` or the terminal where Claude Code was launched)

### Tools are not listed in Claude

1. Restart Claude Code
2. Check that the MCP server is running (it should print a message to stderr when started)
3. Try asking Claude to "List my deployment tools" or "What tools do you have?"

## Advanced

### Running the MCP Server Locally for Testing

To test without setting up Claude Code:

```bash
# From the project root
SESSION_TOKEN=your-token-here API_URL=https://admin.keith.is bun packages/mcp/dist/index.js
```

The server will print to stderr when connected. To send commands, you need an MCP client library (e.g., Claude Code itself, or a Node.js MCP test harness).

### API Token Management

API tokens are managed under **Settings → API Tokens** in the admin panel, which lists each token's name, creation date, and last use. Only a hash of each token is stored, so a lost token can't be recovered: revoke it and create a new one.

API tokens are accepted only in the `Authorization: Bearer` header, and they can't create or revoke other tokens; that takes a dashboard login. The endpoints behind the panel:

| Endpoint | Description |
| --- | --- |
| `GET /api/tokens` | List tokens (`id`, `name`, `created_at`, `last_used_at`) |
| `POST /api/tokens` with `{ "name": "..." }` | Create a token; the response includes `token`, once |
| `DELETE /api/tokens/:id` | Revoke a token |

### Monitoring

The MCP server logs initialization messages to stderr (where Claude Code can see them). For debugging, you can also add `LOG_LEVEL=1` (or higher) to the env vars in your config.

## Support & Feedback

For issues, feature requests, or questions:
1. Check the main Deploy README at `/Volumes/Carrie/projects/deploy/README.md`
2. Review the deployment logs: `journalctl -u deploy.service -f`
3. Check the admin dashboard directly at https://admin.keith.is
