import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { up } from "../../../core/src/database/migrations/018-pageviews";
import { countPageview } from "./pageviews";

test("only configured site HTML GETs contribute to a single daily total", () => {
  const db = new Database(":memory:");
  const store = () => ({ run: (sql: string, params: any[] = []) => db.run(sql, params) });
  up(store());
  const request = new Request("https://example.org/private?token=secret", {
    headers: { cookie: "id=secret", "x-forwarded-for": "192.0.2.1" }
  });
  const html = new Response("hello", { headers: { "Content-Type": "Text/HTML; charset=utf-8" } });
  countPageview("blog", request, html, "", store);
  countPageview("other", request, html, "blog", store);
  for (const method of ["POST", "HEAD"]) {
    countPageview("blog", new Request(request.url, { method }), html, "blog", store);
  }
  for (const status of [302, 404, 500]) {
    countPageview("blog", request, new Response(null, { status, headers: html.headers }), "blog", store);
  }
  countPageview("blog", request, new Response("asset"), "blog", store);
  expect(db.query("SELECT * FROM daily_pageviews").all()).toEqual([]);

  countPageview("blog", request, html, "blog", store);
  countPageview("blog", new Request("https://alias.example.org/"), html, "blog", store);
  expect(db.query("SELECT * FROM daily_pageviews").all()).toEqual([
    { site: "blog", day: new Date().toISOString().slice(0, 10), views: 2 }
  ]);
  expect(html.bodyUsed).toBe(false);
  db.close();
});

test("storage failure does not interrupt serving", () => {
  const html = new Response(null, { headers: { "Content-Type": "text/html" } });
  expect(() => countPageview("blog", new Request("https://example.org"), html, "blog", () => {
    throw new Error("unavailable");
  })).not.toThrow();
});
