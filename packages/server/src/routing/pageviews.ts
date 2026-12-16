import { Database } from "@keithk/deploy-core";

export function countPageview(
  site: string,
  request: Request,
  response: Response | undefined,
  target = process.env.DEPLOY_PAGEVIEW_SITE,
  database: () => Pick<Database, "run"> = () => Database.getInstance()
): void {
  if (!target || site !== target || request.method !== "GET" || response?.status !== 200) {
    return;
  }
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "text/html") return;

  try {
    database().run(
      `INSERT INTO daily_pageviews (site, day, views) VALUES (?, date('now'), 1)
       ON CONFLICT(site, day) DO UPDATE SET views = views + 1`,
      [site]
    );
  } catch {
    // Best effort. A failed counter write must never replace the site response.
  }
}
