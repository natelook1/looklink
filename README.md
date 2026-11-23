# LookLinks

Temporary, revocable links on a domain of your choosing. Point it at something, get a
link, share it with one person, and it stops working on its own.

Built for one recurring situation: showing off an app you're working on to someone
specific, without leaving a permanent hole in your reverse proxy once they've seen it.

This is a tech demo of a tool running in the author's own homelab, published here so
others can see how it's built and adapt it. **It is not a turnkey deploy** — it assumes
you already have Docker Swarm and Traefik set up the same way, and expects you to swap in
your own domain, IPs, and (optionally) SSO. See [Setup expectations](#setup-expectations)
below before you try to run it.

![The admin UI's link-creation form](backend/admin/assets/screenshot.png)

## What it does

Every link has a TTL, an optional max-hit cap, and manual revoke. Every type except
**file** defaults to living on its own subdomain — `https://share-<slug>.example.com` —
rather than a path, and can opt into path mode (`https://share.example.com/<slug>`) instead
when you want several links grouped under one host:

- **Proxy** — give it `10.0.0.20:8080` (any internal `host:port`), reverse-proxies
  straight to it. Bypasses whatever's normally in front of the real route. A small
  countdown badge with the LookLinks logo sits in the bottom-right corner of HTML pages so
  the visitor can see how long they have. Expires automatically.
- **Swarm** — same as proxy, but pick a running Docker Swarm service from a live list
  instead of typing a `host:port`.
- **Redirect** — give it any URL. Visiting it shows the same small corner badge for a
  fraction of a second, then continues to the target — no full page, no button to click.
- **File** — upload a file, get back a link that serves it directly, no badge, no page in
  between. The one type that stays simple on purpose.
- **Grafana** (optional) — pick a dashboard; LookLinks turns on Grafana's own shared
  dashboard for it (read-only, no login) and sends visitors there behind the usual badge.
  When the last link for that dashboard expires or is revoked, the share is deleted in
  Grafana too, so the secret URL dies with the link. Only shares LookLinks created are ever
  touched. Configure with `GRAFANA_URL`, `GRAFANA_PUBLIC_URL` and the
  `looklinks_grafana_token` secret (see `stack/looklinks.yml`).

Every link's TTL is a hard ceiling from creation. Proxy, swarm, and redirect links can
*also* be given a shorter "expire N minutes after first opened" timer — the countdown only
starts once someone actually visits, and whichever deadline (creation-based or use-based)
arrives first wins.

Every hit is logged — timestamp, IP, user-agent, and a best-effort city/region/country
from a free IP geolocation lookup — visible in the admin UI while the link is alive. Only
the top-level page load counts as a hit, not every asset a proxied page loads. The log is
deleted along with the link when it expires.

## Using it

1. Open `https://share.example.com/admin` (put whatever auth you like in front of this —
   see below).
2. Pick a type, fill in the target, set a TTL (with quick presets: 15m/1h/6h/1d/1w, or
   type your own), optionally a shorter "expires after first open" timer, a max hit count,
   or a custom slug.
3. Share the generated link. Watch hits (and their location) come in, revoke early if you
   want, or just let it expire.

## Local development

```bash
cd backend
npm install
cp .env.example .env
npm run dev
```

Runs on `http://localhost:3000`. Path-prefix mode (redirect/file links, or proxy/swarm
links with the "use a path" checkbox) works standalone. Subdomain mode needs a real
reverse proxy in front to route the extra hostnames — see below.

## Setup expectations

This was built for, and is tested against, a specific stack: **Docker Swarm + Traefik**,
with the app's own admin UI additionally gated by a forward-auth SSO layer (the reference
deployment uses Authentik, but any forward-auth-compatible SSO works the same way). If your
infrastructure looks like that, adapting this should mostly be find-and-replace on domain
names and IPs. If it doesn't, here's what each piece assumes and what changes:

- **Domain**: every hostname in the code/config is a placeholder (`example.com`,
  `share.example.com`, `10.0.0.10`, `10.0.0.20:8080`) — set `SHARE_DOMAIN`/`ROOT_DOMAIN` env
  vars to your real domain, and update `traefik-dynamic/looklinks-app.yml` and
  `stack/looklinks.yml` (both marked `CHANGE ME` inline) to match.
- **Subdomain mode requires Traefik** specifically — it works by writing Traefik's native
  dynamic-config file format to a directory Traefik's file provider watches (see
  `backend/src/subdomain-route.ts`). If you run a different reverse proxy, or none, use
  **path-prefix mode** for every link (the checkbox in the admin UI, or `subdomain: false`
  via the API) — that mode is proxy-agnostic and needs nothing beyond routing traffic for
  your domain to the container's exposed port.
- **The "swarm" link type requires Docker Swarm mode** and a read-only Docker socket mount
  (`backend/src/docker.ts`) to list running services. If you're on plain Docker/Compose,
  either ignore that link type (the API call fails gracefully if the socket isn't
  reachable) or remove the socket mount and drop the option from the admin UI's type
  selector. The **proxy** type (manual `host:port`) covers the same use case without it.
- **`/admin` has no authentication of its own** beyond a shared API key
  (`looklinks_api_key` secret / `API_KEY` env var) — everything else (SSO, forward-auth,
  network-level restriction) is expected to happen at your reverse-proxy layer, the same
  way `traefik-dynamic/looklinks-app.yml`'s `authentik-fwd@docker` middleware does for the
  reference deployment. Swap that middleware line for whatever your setup uses, or remove
  it and rely on the API key alone if you don't have an SSO layer.
- **Deploying** (`deploy.ps1`) is an SSH-build-on-a-specific-server script, not a
  `docker-compose up` — it assumes passwordless/keyed SSH and sudo to a Docker Swarm
  manager node. Treat it as a reference for the deploy *steps* (upload source, build image
  on the server, `docker stack deploy`) rather than something you run unmodified; the
  `$SERVER`/paths at the top are marked `CHANGE ME`.

None of this is hidden behind magic — every placeholder is a real env var or a clearly
marked line in a config file, not something buried in application logic.

## Project layout

```
backend/
  src/
    index.ts         — Hono app: routes, admin API, resolveLink() dispatch
    db.ts             — SQLite schema (links, access_log)
    proxy.ts          — reverse-proxies proxy/swarm links, injects the countdown badge
    interstitial.ts   — brief badge-only transition page for redirect links
    subdomain-route.ts — writes/removes per-link Traefik subdomain routers
    docker.ts          — lists Swarm services for the "swarm" type
    sweep.ts            — expiry sweep, revoke, cleanup
    geoip.ts             — best-effort IP geolocation for the access log
  admin/
    index.html      — single-page admin UI (key-gated, no build step)
    assets/logo.png — shared logo (admin header, favicon, redirect badge, countdown badge)
stack/
  looklinks.yml           — Docker Swarm stack definition (CHANGE ME: domain/IP values)
traefik-dynamic/
  looklinks-app.yml       — static Traefik routes (CHANGE ME: domain/IP/SSO middleware)
deploy.ps1                — reference SSH deploy script (CHANGE ME: server/paths)
```

## Why this shape

Hono + better-sqlite3, one Docker Swarm service, secrets via `/run/secrets`, deploy by
building the image on the server over SSH rather than a registry/CI pipeline — a small,
low-ceremony stack for a small, low-traffic personal tool. Only `/admin` sits behind SSO
at the reverse-proxy layer; every share link stays public by design, since gating them
would defeat the entire point of the tool.

Proxy and swarm links are reverse-proxied through the app itself (`backend/src/proxy.ts`)
rather than routed straight to the target by the reverse proxy — that costs one extra hop,
in exchange for the countdown badge and access logging actually working. Redirect links get
a near-instant badge-only transition page instead of a real 302, for the same reason: a
plain redirect has no document to put a badge on.
