// ABOUTME: Proxies HTTP requests and WebSocket connections to local development servers.
// ABOUTME: Handles both regular HTTP proxying and WebSocket upgrade/tunneling.

import { debug, info, warn } from "./logging";
import { processManager } from "./process-manager";
import type { Server, ServerWebSocket } from "bun";

// Type for WebSocket data passed during upgrade
export interface WsProxyData {
  targetWs: WebSocket;
  targetPort: number;
  clientWs?: ServerWebSocket<WsProxyData>;
  pendingMessages: Array<string | ArrayBuffer | Blob>;
  targetClosed?: { code?: number; reason?: string } | null;
}

const MAX_PROXY_BODY_BYTES = 50 * 1024 * 1024; // 50 MB safety cap for buffered bodies

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function stripHopByHopHeaders(headers: Headers): void {
  const connection = headers.get("connection");
  if (connection) {
    for (const token of connection.split(",")) {
      const name = token.trim().toLowerCase();
      if (name) {
        headers.delete(name);
      }
    }
  }
  for (const name of HOP_BY_HOP_HEADERS) {
    headers.delete(name);
  }
}

function stripDeployShareCookie(cookieHeader: string): string {
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      const eq = part.indexOf("=");
      const name = eq > 0 ? part.slice(0, eq).trim() : part;
      return name !== "deploy_share" && name.length > 0;
    })
    .join("; ");
}

function buildUpstreamSearch(url: URL): string {
  if (!url.search) return "";
  const params = new URLSearchParams(url.searchParams);
  params.delete("share_token");
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

function safeCloseCode(code?: number): number | undefined {
  if (code === undefined) return undefined;
  // RFC 6455: 1004, 1005, 1006, 1015 are reserved and cannot be sent in close()
  if (code < 1000 || code >= 5000 || code === 1004 || code === 1005 || code === 1006 || code === 1015) {
    return undefined;
  }
  return code;
}

function safeCloseWs(
  ws: { close: (code?: number, reason?: string) => void },
  code?: number,
  reason?: string
): void {
  const validCode = safeCloseCode(code);
  try {
    if (validCode !== undefined) {
      ws.close(validCode, reason);
    } else {
      ws.close();
    }
  } catch {
    try {
      ws.close();
    } catch {
      // Already closed
    }
  }
}

async function readBodyWithLimit(
  request: Request,
  maxBytes: number
): Promise<{ body: Uint8Array; tooLarge: false } | { tooLarge: true }> {
  const contentLength = request.headers.get("content-length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { tooLarge: true };
    }
  }

  if (!request.body) {
    return { body: new Uint8Array(0), tooLarge: false };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body: combined, tooLarge: false };
}

/**
 * Checks if a request is a WebSocket upgrade request.
 */
export function isWebSocketUpgrade(request: Request): boolean {
  const upgrade = request.headers.get("Upgrade");
  return upgrade?.toLowerCase() === "websocket";
}

/**
 * X-Forwarded-For should be a comma-separated list of bare IPs. Some upstream
 * proxies (Caddy's `{remote}` placeholder) include the ephemeral client port —
 * `192.0.2.1:60527`. Strict upstream parsers (Cobalt) reject those, so strip
 * any trailing port. Handles bare IPv4, IPv4:port, and bracketed IPv6 forms.
 */
export function stripIpPort(raw: string): string {
  const first = raw.split(",")[0].trim();
  if (first.startsWith("[")) {
    const end = first.indexOf("]");
    return end > 0 ? first.slice(1, end) : first;
  }
  // IPv4:port has exactly one colon. Bare IPv6 has many colons; leave alone.
  return first.split(":").length === 2 ? first.split(":")[0] : first;
}

/**
 * Creates WebSocket handlers for the server.
 * This should be passed to Bun.serve websocket option.
 */
export function createWebSocketHandlers() {
  return {
    open(ws: ServerWebSocket<WsProxyData>) {
      debug("WebSocket proxy: client connected");
      const data = ws.data;
      const targetWs = data?.targetWs;
      if (targetWs) {
        data.clientWs = ws;

        // Flush any frames that arrived from upstream before open() fired
        while (data.pendingMessages.length > 0) {
          const queued = data.pendingMessages.shift()!;
          if (ws.readyState === 1) {
            if (queued instanceof Blob) {
              queued.arrayBuffer().then((buf) => {
                if (ws.readyState === 1) ws.send(buf);
              }).catch(() => {});
            } else {
              ws.send(queued);
            }
          }
        }

        // If upstream closed before open() fired, close the client immediately
        if (data.targetClosed) {
          safeCloseWs(ws, data.targetClosed.code, data.targetClosed.reason);
          return;
        }

        // Set up live message relay from target to client
        targetWs.onmessage = (event) => {
          if (ws.readyState === 1) {
            ws.send(event.data);
          }
        };

        targetWs.onclose = (event) => {
          debug("WebSocket proxy: target closed, closing client");
          safeCloseWs(ws, event.code, event.reason);
        };

        targetWs.onerror = () => {
          debug("WebSocket proxy: target error");
          safeCloseWs(ws);
        };
      }
    },
    message(ws: ServerWebSocket<WsProxyData>, message: string | Buffer) {
      const targetWs = ws.data?.targetWs;
      if (targetWs && targetWs.readyState === WebSocket.OPEN) {
        targetWs.send(message);
      }
    },
    close(ws: ServerWebSocket<WsProxyData>, code: number, reason: string) {
      debug("WebSocket proxy: client disconnected (" + code + ")");
      const targetWs = ws.data?.targetWs;
      if (targetWs && targetWs.readyState !== WebSocket.CLOSED && targetWs.readyState !== WebSocket.CLOSING) {
        safeCloseWs(targetWs, code, reason);
      }
    },
  };
}

/**
 * Upgrades an HTTP request to a WebSocket connection and proxies it to the target.
 * Returns a Response if upgrade fails, undefined on success.
 */
export async function upgradeWebSocket(
  request: Request,
  server: Server<WsProxyData>,
  targetPort: number
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const targetUrl =
    "ws://localhost:" + targetPort + url.pathname + buildUpstreamSearch(url);

  debug("WebSocket proxy: upgrading connection to " + targetUrl);

  const pendingMessages: Array<string | ArrayBuffer | Blob> = [];
  const data: WsProxyData = {
    targetWs: null as unknown as WebSocket,
    targetPort,
    pendingMessages,
    targetClosed: null,
  };

  // Forward subprotocols if requested
  const protocolsHeader = request.headers.get("sec-websocket-protocol");
  const protocols = protocolsHeader
    ? protocolsHeader.split(",").map((p) => p.trim()).filter(Boolean)
    : undefined;

  // Create connection to target server first
  const targetWs = protocols?.length
    ? new WebSocket(targetUrl, protocols)
    : new WebSocket(targetUrl);
  data.targetWs = targetWs;

  // Buffer any messages/close events that arrive between onopen and client open()
  targetWs.onmessage = (event) => {
    if (data.clientWs && data.clientWs.readyState === 1) {
      data.clientWs.send(event.data);
    } else if (pendingMessages.length < 1000) {
      pendingMessages.push(event.data);
    }
  };

  // Wait for connection to be established
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("WebSocket connection timeout")),
        5000
      );
      targetWs.onopen = () => {
        clearTimeout(timeout);
        resolve();
      };
      targetWs.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("WebSocket connection failed"));
      };
      targetWs.onclose = (event) => {
        clearTimeout(timeout);
        data.targetClosed = { code: event.code, reason: event.reason };
        reject(new Error("WebSocket closed before opening"));
      };
    });
  } catch (err) {
    debug(
      "WebSocket proxy: failed to connect to target: " +
        (err instanceof Error ? err.message : String(err))
    );
    safeCloseWs(targetWs);
    return new Response(
      "WebSocket proxy error: " +
        (err instanceof Error ? err.message : String(err)),
      { status: 502 }
    );
  }

  // Track target close/error occurring between open and Bun's open(ws) callback
  targetWs.onclose = (event) => {
    data.targetClosed = { code: event.code, reason: event.reason };
    if (data.clientWs) {
      safeCloseWs(data.clientWs, event.code, event.reason);
    }
  };
  targetWs.onerror = () => {
    data.targetClosed = {};
    if (data.clientWs) {
      safeCloseWs(data.clientWs);
    }
  };

  // Upgrade the client connection - the open handler will flush buffered messages and relay
  const upgraded = server.upgrade(request, { data });

  if (!upgraded) {
    safeCloseWs(targetWs);
    return new Response("WebSocket upgrade failed", { status: 500 });
  }

  return undefined;
}

/**
 * Proxies a request to a local development server.
 */
export async function proxyRequest(
  request: Request,
  targetPort: number,
  server?: Server<WsProxyData>
): Promise<Response> {
  // Handle WebSocket upgrade requests
  if (isWebSocketUpgrade(request)) {
    if (!server) {
      debug("WebSocket upgrade requested but no server reference provided");
      return new Response("WebSocket upgrades require server reference", { status: 500 });
    }
    const result = await upgradeWebSocket(request, server, targetPort);
    if (result) {
      return result;
    }
    // Successful upgrade - return empty response (Bun handles the rest)
    return new Response(null, { status: 101 });
  }

  const url = new URL(request.url);
  const pathname = url.pathname;
  const targetUrl =
    "http://localhost:" + targetPort + pathname + buildUpstreamSearch(url);

  debug("Proxying request to: " + targetUrl);

  try {
    const headers = new Headers(request.headers);
    stripHopByHopHeaders(headers);

    // Strip internal deploy_share cookie before forwarding to user applications
    const cookieHeader = headers.get("cookie");
    if (cookieHeader && cookieHeader.includes("deploy_share=")) {
      const cleaned = stripDeployShareCookie(cookieHeader);
      if (cleaned) {
        headers.set("cookie", cleaned);
      } else {
        headers.delete("cookie");
      }
    }

    const originalHost =
      request.headers.get("Host") || request.headers.get("X-Forwarded-Host");
    if (originalHost) {
      headers.set("X-Forwarded-Host", originalHost);
    }

    const clientIp = stripIpPort(
      request.headers.get("X-Forwarded-For") ||
        request.headers.get("X-Real-IP") ||
        "127.0.0.1"
    );
    headers.set("X-Forwarded-For", clientIp);
    headers.set("X-Real-IP", clientIp);
    headers.set(
      "X-Forwarded-Proto",
      request.headers.get("X-Forwarded-Proto") || "https"
    );

    // Hand the app the host the visitor used, as Caddy does for us. Apps build
    // absolute URLs and resolve per-host behavior (wildcard subdomains) from it.
    headers.set("Host", originalHost || "localhost:" + targetPort);

    const hasBody = request.method !== "GET" && request.method !== "HEAD";

    // Buffer the body into memory with a size cap before forwarding. Streaming a
    // Request body via Bun fetch silently drops it for some content shapes.
    let bodyBuffer: Uint8Array | undefined;
    if (hasBody) {
      const readResult = await readBodyWithLimit(request, MAX_PROXY_BODY_BYTES);
      if (readResult.tooLarge) {
        return new Response("Payload Too Large", { status: 413 });
      }
      bodyBuffer = readResult.body;
    }

    // Let fetch compute Content-Length from the buffered body; keep Content-Encoding
    // untouched if the client sent a compressed request body so upstream can decode it.
    headers.delete("content-length");

    const proxyReq = new Request(targetUrl, {
      method: request.method,
      headers: headers,
      body: bodyBuffer,
    });

    // Abort the upstream fetch when the visitor disconnects. Without this, a
    // never-ending response (SSE streams) holds its upstream connection forever,
    // and enough of them exhaust Bun's fetch pool for every site.
    const response = await fetch(proxyReq, {
      redirect: "manual",
      signal: request.signal,
    });

    const responseHeaders = new Headers(response.headers);
    stripHopByHopHeaders(responseHeaders);
    // Do not inject a blanket Access-Control-Allow-Origin. Let each site set
    // its own CORS headers; injecting * here would make private sites readable
    // from any origin.
    responseHeaders.delete("Content-Encoding");
    responseHeaders.delete("Content-Length");

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    });
  } catch (err) {
    return new Response(
      "Error connecting to server: " +
        (err instanceof Error ? err.message : String(err)),
      { status: 502 }
    );
  }
}

/**
 * Starts a development server for a static-build site.
 */
export async function startDevServer(
  sitePath: string,
  port: number,
  packageManager: string,
  devScript: string,
  siteSubdomain?: string
): Promise<boolean> {
  const siteName = siteSubdomain || require("path").basename(sitePath);

  if (processManager.hasProcess(siteName, port)) {
    debug("Dev server for " + siteName + " is already running on port " + port);
    return true;
  }

  info(
    "Starting dev server for " + siteName + " on port " + port + " with script: " + devScript
  );

  try {
    const success = await processManager.startProcess(
      siteName,
      port,
      devScript,
      sitePath,
      "static-build",
      { PACKAGE_MANAGER: packageManager, MODE: "dev" }
    );

    if (success) {
      info("Successfully started dev server for " + siteName + " on port " + port);
    } else {
      warn("Failed to start dev server for " + siteName + " on port " + port);
    }

    return success;
  } catch (err) {
    warn("Error starting dev server for " + siteName + ": " + err);
    return false;
  }
}
