// ABOUTME: Tests for the Umami integration against a stand-in Umami server.
// ABOUTME: Covers connecting, registering sites, adding the tracker to HTML, and relaying its requests.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mockModuleScoped } from "../../../tests/helpers/mock-module";

const settings = new Map<string, string>();
const sites = new Map<string, any>();

await mockModuleScoped("@keithk/deploy-core", () => ({
  settingsModel: {
    get: (key: string) => settings.get(key) ?? null,
    set: (key: string, value: string) => void settings.set(key, value),
    delete: (key: string) => settings.delete(key),
  },
  siteModel: {
    findById: (id: string) => sites.get(id) ?? null,
    update: (id: string, data: any) => {
      sites.set(id, { ...sites.get(id), ...data });
      return sites.get(id);
    },
  },
  encrypt: (value: string) => `enc(${value})`,
  decrypt: (value: string) => value.slice(4, -1),
}));

const {
  addTracker,
  analyticsDashboardUrl,
  connectAnalytics,
  disableAnalytics,
  enableAnalytics,
  handleTrackerRequest,
} = await import("../analytics");

const websites = new Map<string, any>();
let relayed: { path: string; headers: Headers; body: string } | null = null;
let passwordChangeRequired = false;

const umamiServer = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/auth/login") {
      const { password } = await request.json();
      if (password !== "right") return Response.json({}, { status: 401 });
      return Response.json({ token: "t0ken", user: { passwordChangeRequired } });
    }
    if (pathname === "/script.js" || pathname === "/api/send") {
      relayed = { path: pathname, headers: request.headers, body: await request.text() };
      return new Response("ok");
    }
    if (request.headers.get("authorization") !== "Bearer t0ken") {
      return new Response(null, { status: 401 });
    }
    if (request.method === "POST") {
      const website = await request.json();
      websites.set(website.id, website);
      return Response.json(website);
    }
    const website = websites.get(pathname.split("/").pop()!);
    return website ? Response.json(website) : Response.json({}, { status: 401 });
  },
});

afterAll(() => umamiServer.stop(true));

const blog = () => sites.get("blog-id");
const html = (body: string) => new Response(body, { headers: { "Content-Type": "text/html" } });

beforeEach(() => {
  settings.clear();
  websites.clear();
  relayed = null;
  passwordChangeRequired = false;
  settings.set("domain", "example.com");
  sites.set("umami-id", { id: "umami-id", name: "stats", status: "running", port: umamiServer.port, custom_domains: "[]" });
  sites.set("blog-id", { id: "blog-id", name: "blog", status: "running", port: 1, custom_domains: "[]", analytics_enabled: 0 });
});

describe("connectAnalytics", () => {
  test("stores the login encrypted once Umami accepts it", async () => {
    await connectAnalytics("umami-id", "admin", "right");
    expect(settings.get("analytics_site")).toBe("umami-id");
    expect(settings.get("analytics_password")).toBe("enc(right)");
  });

  test("stores nothing when the login is wrong, the password is the default, or the site sleeps", async () => {
    await expect(connectAnalytics("umami-id", "admin", "wrong")).rejects.toThrow("rejected");
    passwordChangeRequired = true;
    await expect(connectAnalytics("umami-id", "admin", "right")).rejects.toThrow("default password");
    sites.get("umami-id").sleep_enabled = 1;
    await expect(connectAnalytics("umami-id", "admin", "right")).rejects.toThrow("sleep");
    expect(settings.has("analytics_site")).toBe(false);
  });
});

describe("enableAnalytics", () => {
  test("registers the site under its own ID and turns tracking on", async () => {
    await connectAnalytics("umami-id", "admin", "right");
    await enableAnalytics(blog());
    expect(websites.get("blog-id")).toEqual({ id: "blog-id", name: "blog", domain: "blog.example.com" });
    expect(blog().analytics_enabled).toBe(true);
    expect(analyticsDashboardUrl(blog())).toBe("https://stats.example.com/websites/blog-id");
  });

  test("reuses the existing Umami website when turned back on", async () => {
    await connectAnalytics("umami-id", "admin", "right");
    await enableAnalytics(blog());
    const original = websites.get("blog-id");
    disableAnalytics(blog());
    expect(blog().analytics_enabled).toBe(false);
    await enableAnalytics(blog());
    expect(websites.get("blog-id")).toBe(original);
  });

  test("leaves tracking off when no analytics server is connected", async () => {
    await expect(enableAnalytics(blog())).rejects.toThrow("No analytics server");
    expect(blog().analytics_enabled).toBe(0);
  });
});

describe("addTracker", () => {
  const page = "<html><head><title>hi</title></head><body>hello</body></html>";
  const get = new Request("https://blog.example.com/");

  test("adds the script to the head of a tracked site's pages", async () => {
    const text = await addTracker(get, html(page), { ...blog(), analytics_enabled: 1 }).text();
    expect(text).toMatch(/<title>hi<\/title><script defer src="\/__deploy\/stats\.js" data-website-id="blog-id"[^>]*><\/script><\/head>/);
    expect(text).toContain("<body>hello</body>");
  });

  test("returns untracked sites, errors, and non-HTML untouched", () => {
    const tracked = { ...blog(), analytics_enabled: 1 };
    const untracked = html(page);
    expect(addTracker(get, untracked, blog())).toBe(untracked);
    const missing = new Response(page, { status: 404, headers: { "Content-Type": "text/html" } });
    expect(addTracker(get, missing, tracked)).toBe(missing);
    const json = Response.json({ page });
    expect(addTracker(get, json, tracked)).toBe(json);
  });
});

describe("handleTrackerRequest", () => {
  const send = () =>
    new Request("https://blog.example.com/__deploy/api/send", {
      method: "POST",
      headers: { cookie: "id=secret", authorization: "Bearer secret", "x-forwarded-for": "192.0.2.1" },
      body: '{"type":"event"}',
    });

  beforeEach(() => {
    settings.set("analytics_site", "umami-id");
    blog().analytics_enabled = 1;
  });

  test("relays visits with the visitor's IP but not their credentials", async () => {
    const response = await handleTrackerRequest(send(), blog());
    expect(response!.status).toBe(200);
    expect(relayed!.path).toBe("/api/send");
    expect(relayed!.body).toBe('{"type":"event"}');
    expect(relayed!.headers.get("x-real-ip")).toBe("192.0.2.1");
    expect(relayed!.headers.has("cookie")).toBe(false);
    expect(relayed!.headers.has("authorization")).toBe(false);
  });

  test("ignores other paths, other methods, and untracked sites", async () => {
    const tracked = blog();
    expect(await handleTrackerRequest(new Request("https://blog.example.com/api/send", { method: "POST" }), tracked)).toBeNull();
    expect(await handleTrackerRequest(new Request("https://blog.example.com/__deploy/api/send"), tracked)).toBeNull();
    expect(await handleTrackerRequest(send(), { ...tracked, analytics_enabled: 0 })).toBeNull();
    expect(relayed).toBeNull();
  });

  test("answers 503 while Umami is stopped", async () => {
    sites.get("umami-id").status = "stopped";
    expect((await handleTrackerRequest(send(), blog()))!.status).toBe(503);
  });
});
