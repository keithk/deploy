# Analytics

Deploy can count visits to any of your sites with [Umami](https://umami.is), a cookie-free analytics app that you host yourself. One Umami runs as an ordinary Deploy site, and every tracked site saves to its database.

---

## How It Works

```
blog.example.com/any-page     Deploy adds <script src="/__deploy/stats.js"> to the HTML
blog.example.com/__deploy/…   Deploy relays the script and its data to Umami
stats.example.com             Umami's dashboard
```

The tracked site needs no code change or redeploy. Its cookies and `Authorization` header are never passed to Umami.

---

## Setting Up Umami

This needs a [registered database server](databases.md) and takes a few minutes, once.

1. Create a compose site. `stats` is a good name. Set the primary service to `umami` and the port to `3000`, and leave the site **private** for now:

   ```yaml
   services:
     umami:
       image: ghcr.io/umami-software/umami:3.5.1
       init: true
       restart: always
       environment:
         CLIENT_IP_HEADER: x-real-ip
         SKIP_LOCATION_HEADERS: "1"
         DISABLE_TELEMETRY: "1"
   ```

2. Under the site's **Environment** tab, add `APP_SECRET` with a random value (`openssl rand -hex 32`).
3. Under **Settings**, attach a database and make sure **Sleep** is off. Visits aren't counted while Umami sleeps.
4. Deploy it, then open it with a share link. Log in as `admin` / `umami` and change the password.
5. Make the site **public**. Umami has its own login.
6. In Deploy's **Settings → Analytics**, pick the site and enter the Umami username and new password. The password is encrypted at rest with `DEPLOY_ENCRYPTION_KEY`.

Deploy can't use a Umami login that has two-factor turned on. If you want two-factor for yourself, make a second Umami user for Deploy.

---

## Turning It On for a Site

Open the site, go to **Settings**, and tick **Count visits to this site**. **Open dashboard** goes to that site's page in Umami, which includes a live view.

Unticking it stops counting. The history stays in Umami, and ticking it again picks up where it left off. Deleting a site from Deploy also leaves its history in Umami.

### Via API

```bash
# Turn on
curl -X POST https://admin.yourdomain.com/api/sites/$SITE_ID/analytics -b "session=$TOKEN"

# Turn off
curl -X DELETE https://admin.yourdomain.com/api/sites/$SITE_ID/analytics -b "session=$TOKEN"
```

---

## Good to Know

- If Umami is down, your sites load as usual and those visits go uncounted.
- A browser that already has a page cached may not get the script until that page changes.
- The script goes in the page's `<head>`. A page that leaves out the `<head>` tag isn't tracked.
- A site with a strict Content Security Policy must allow scripts and connections from `'self'`.
- Sites served from the filesystem rather than the dashboard can't be tracked.

---

## Related Documentation

- [Databases](databases.md) — Register the Postgres server Umami uses
- [Compose Sites](compose-sites.md) — How compose sites are deployed
