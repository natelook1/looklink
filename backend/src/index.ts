import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import httpProxy from 'http-proxy'
import { customAlphabet } from 'nanoid'
import QRCode from 'qrcode'
import { db, LinkRow } from './db'
import { startSweeper, revokeLink } from './sweep'
import { startMetricsServer } from './metrics'
import { lookupGeo } from './geoip'
import { proxyRequest } from './proxy'
import { redirectBadgePage } from './interstitial'
import { listSwarmServices } from './docker'
import { writeSubdomainRoute, subdomainHost, parseSubdomainSlug } from './subdomain-route'
import { grafanaEnabled, listDashboards, dashboardTitle, ensureShare, shareUrlFor, DASHBOARD_UID_RE, GRAFANA_HOSTPORT, shareTokenFor, grafanaProxyPath, scrubGrafanaRequestHeaders } from './grafana'

// ============================================================
// Config
// ============================================================
function readSecret(secretName: string, envFallback?: string): string {
  try {
    return fs.readFileSync(`/run/secrets/${secretName}`, 'utf8').trim()
  } catch {
    return (envFallback ? process.env[envFallback] : undefined) || ''
  }
}

const API_KEY = readSecret('looklinks_api_key', 'API_KEY')
const PORT = parseInt(process.env.PORT || '3000')
const SHARE_DOMAIN = process.env.SHARE_DOMAIN || 'share.example.com'
const UPLOAD_DIR = process.env.UPLOAD_DIR || '/data/uploads'
const DEFAULT_TTL_MINUTES = parseInt(process.env.DEFAULT_TTL_MINUTES || '60')
const MAX_UPLOAD_BYTES = parseInt(process.env.MAX_UPLOAD_BYTES || `${500 * 1024 * 1024}`) // 500MB

fs.mkdirSync(UPLOAD_DIR, { recursive: true })

const slugAlphabet = '23456789abcdefghjkmnpqrstuvwxyz' // no ambiguous chars
const genSlug = customAlphabet(slugAlphabet, 8)

// Every link lives at the domain root (share.example.com/<slug>), so these
// top-level paths are off-limits as slugs.
const RESERVED_SLUGS = new Set(['admin', 'api', 'health'])

const app = new Hono()

// Extensions that corporate DLP/malware filters routinely block outright.
// Strict-mode file links refuse them up front instead of failing at the
// visitor's proxy with an opaque block page.
const STRICT_BLOCKED_EXT = new Set([
  '.exe', '.msi', '.bat', '.cmd', '.com', '.scr', '.ps1', '.vbs', '.js', '.jar',
  '.dll', '.apk', '.dmg', '.pkg', '.sh', '.hta', '.lnk', '.iso', '.img',
  '.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.html', '.htm', '.svg',
  '.docm', '.xlsm', '.pptm',
])

// Headers sent on every strict-mode response. No CSP on proxied pages,
// since that would break whatever app is behind the link.
function applyStrictHeaders(res: Response, opts: { csp?: boolean } = {}): Response {
  const h = res.headers
  h.set('Strict-Transport-Security', 'max-age=31536000')
  h.set('X-Content-Type-Options', 'nosniff')
  h.set('Referrer-Policy', 'no-referrer')
  h.set('X-Robots-Tag', 'noindex, nofollow')
  if (opts.csp) h.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'")
  return res
}

// ============================================================
// Middleware
// ============================================================
app.use('*', async (c, next) => {
  const start = Date.now()
  await next()
  console.log(`[req] ${c.req.method} ${c.req.path} ${c.res.status} ${Date.now() - start}ms`)
})

app.onError((err, c) => {
  console.error('[unhandled]', err)
  return c.json({ error: 'Internal server error' }, 500)
})

// Subdomain-mode links (the default for every type) arrive as
// share-<slug>.ROOT_DOMAIN with an arbitrary path (there's no /<slug>
// prefix to match on) — Traefik already routed strictly by Host() to get
// here (see subdomain-route.ts), so this just extracts the slug from the
// Host header and hands off to resolveLink() with an empty prefix (nothing
// to strip; the app owns the whole path here — only meaningful for
// isProxyLike types, whose sub-resources live under arbitrary paths;
// redirect/file always resolve at the bare host root regardless of prefix).
// Registered first, before even the /api/* key gate and /admin — a
// subdomain-mode proxy target's own frontend may itself call /api/* paths
// (this bit Download Space Monitor's app.js in practice), which must never
// be intercepted by *this* app's API. A request whose Host doesn't match
// the share-<slug> shape at all falls through untouched.
app.use('*', async (c, next) => {
  const host = c.req.header('host') || ''
  const slug = parseSubdomainSlug(host)
  if (!slug) return next()

  const link = findActiveLink(slug)
  if (!link || !link.subdomain) {
    return c.text('This link has expired or does not exist.', 404)
  }

  // redirect/file links have no sub-resources — every request to their
  // subdomain IS the visit. proxy-like links do (JS/CSS/images/API calls
  // the proxied page loads), so only the bare `/` request counts; anything
  // deeper skips recordVisit and goes straight to proxyRequest, same split
  // /:slug vs /:slug/* uses in path-prefix mode below. Getting this wrong
  // either inflates hit counts + fires a geo lookup per asset, or (the
  // version that shipped once) drops visit-recording from this middleware
  // entirely — see git history around this file if debugging a repeat.
  if (link.type === 'grafana') return grafanaProxy(c, link)
  if (!isProxyLike(link.type)) return resolveLink(c, link, '')

  const url = new URL(c.req.url)
  if (url.pathname === '/') recordVisit(c, link)
  return proxyRequest(c.req.raw, '', link)
})

app.get('/health', (c) => c.json({ ok: true }))

// Logo asset — served from a fixed public path (not under /admin) since
// it needs to load unauthenticated on interstitial pages and the injected
// proxy countdown badge, both of which are visited by people who never
// pass through Authentik.
app.get('/_looklinks-logo.png', (c) => {
  const buf = fs.readFileSync(path.join(__dirname, '..', 'admin', 'assets', 'logo.png'))
  return c.body(new Uint8Array(buf), 200, {
    'Content-Type': 'image/png',
    'Cache-Control': 'public, max-age=86400',
  })
})

// Constant-time comparison — a plain !== leaks how many leading characters
// of a guessed key are correct via response timing, letting an attacker
// recover the key byte-by-byte faster than brute-forcing the full keyspace.
// Lengths must match before timingSafeEqual can run at all (it throws on
// mismatched buffer lengths), so that check is a fast-path, not a shortcut
// back into the same timing leak — an attacker only learns "right length or
// not," not which bytes are correct.
function safeKeyEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function requireApiKey(c: any, next: any) {
  const key = c.req.header('x-api-key') || ''
  if (!API_KEY || !safeKeyEqual(key, API_KEY)) return c.json({ error: 'Unauthorized' }, 401)
  return next()
}

app.use('/api/*', requireApiKey)

// ============================================================
// Admin UI (static) — gated by Authentik forward-auth at the Traefik
// router level (see traefik-dynamic/looklinks-app.yml), not by this app.
// Lives at /admin, not /, so it can't collide with a link slug.
// ============================================================
app.get('/admin', async (c) => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin', 'index.html'), 'utf8')
  return c.html(html)
})

// ============================================================
// Link creation
// ============================================================
function linkUrl(link: LinkRow): string {
  if (link.subdomain) return `https://${subdomainHost(link.slug)}/`
  if (link.type === 'proxy' || link.type === 'swarm') return `https://${SHARE_DOMAIN}/${link.slug}/`
  return `https://${SHARE_DOMAIN}/${link.slug}`
}

function toPublic(link: LinkRow) {
  return {
    slug: link.slug,
    type: link.type,
    label: link.label,
    target: link.type === 'file' ? link.original_name : link.target,
    subdomain: !!link.subdomain,
    strict: !!link.strict,
    url: linkUrl(link),
    hits: link.hits,
    maxHits: link.max_hits,
    createdAt: link.created_at,
    ttlMinutes: link.ttl_minutes,
    useTtlMinutes: link.use_ttl_minutes,
    // Effective deadline right now — creation-based ceiling until first hit,
    // then tightened to first-hit + useTtlMinutes if that's sooner.
    expiresAt: link.expires_at,
  }
}

function validateSlug(slug: string): string | null {
  if (!/^[a-z0-9\-]{3,32}$/i.test(slug)) return 'slug must be 3-32 alphanumeric/hyphen characters'
  if (RESERVED_SLUGS.has(slug.toLowerCase())) return `"${slug}" is reserved and can't be used as a slug`
  return null
}

// Deliberately narrow: this tool exists to proxy your own LAN (10.x,
// 192.168.x, 172.16-31.x are all intentionally allowed — that's the whole
// point), so a broad private-IP blocklist would break the feature. Only
// blocks link-local addresses (169.254.0.0/16), which are never a
// legitimate proxy target and specifically include the cloud
// metadata-service IP (169.254.169.254 on AWS/GCP/Azure/DigitalOcean) that
// would otherwise let a proxy link exfiltrate instance credentials if this
// ever runs on cloud infrastructure rather than bare-metal.
function isBlockedProxyHost(host: string): boolean {
  return /^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)
}

app.get('/api/links', (c) => {
  const rows = db.prepare(`SELECT * FROM links WHERE revoked = 0 ORDER BY created_at DESC`).all() as LinkRow[]
  return c.json(rows.map(toPublic))
})

// Powers the "swarm" type's service picker in the admin UI — live query
// against the Docker socket, not cached, since services come and go.
app.get('/api/swarm-services', async (c) => {
  try {
    const services = await listSwarmServices()
    return c.json(services)
  } catch (err) {
    console.error('[swarm-services] failed to list services:', err)
    return c.json({ error: 'Could not reach the Docker socket' }, 502)
  }
})

// Powers the "grafana" type's dashboard picker. 404 when the integration
// isn't configured, so the admin UI can hide the option.
app.get('/api/grafana-dashboards', async (c) => {
  if (!grafanaEnabled()) return c.json({ error: 'Grafana sharing is not configured' }, 404)
  try {
    return c.json(await listDashboards())
  } catch (err) {
    console.error('[grafana] list failed:', err)
    return c.json({ error: 'Could not reach Grafana' }, 502)
  }
})

app.post('/api/links', async (c) => {
  const body = await c.req.json()
  let { type, target, label, ttlMinutes, useTtlMinutes, maxHits, slug: requestedSlug, subdomain, strict } = body as {
    type: 'proxy' | 'swarm' | 'redirect' | 'grafana'
    target: string
    label?: string
    ttlMinutes?: number
    useTtlMinutes?: number
    maxHits?: number
    slug?: string
    subdomain?: boolean
    strict?: boolean
  }

  if (type !== 'proxy' && type !== 'swarm' && type !== 'redirect' && type !== 'grafana') {
    return c.json({ error: 'type must be "proxy", "swarm", "redirect", or "grafana"' }, 400)
  }
  if (type === 'grafana') {
    if (!grafanaEnabled()) return c.json({ error: 'Grafana sharing is not configured' }, 400)
    if (typeof target !== 'string' || !DASHBOARD_UID_RE.test(target)) {
      return c.json({ error: 'grafana target must be a dashboard uid' }, 400)
    }
  }
  if (!target || typeof target !== 'string') {
    return c.json({ error: 'target is required' }, 400)
  }
  if (type === 'proxy' && !/^[a-zA-Z0-9.\-]+:\d+$/.test(target)) {
    return c.json({ error: 'proxy target must look like host:port' }, 400)
  }
  if (type === 'swarm' && !/^[a-zA-Z0-9_.\-]+:\d+$/.test(target)) {
    return c.json({ error: 'swarm target must look like service-name:port' }, 400)
  }
  if ((type === 'proxy' || type === 'swarm') && isBlockedProxyHost(target.split(':')[0])) {
    return c.json({ error: 'this target is not allowed (cloud metadata / link-local addresses are blocked)' }, 400)
  }
  if (type === 'redirect') {
    let parsedTarget: URL
    try {
      parsedTarget = new URL(target)
    } catch {
      return c.json({ error: 'redirect target must be a valid URL' }, 400)
    }
    // Reject javascript:/data:/file:/etc — new URL() happily parses those,
    // and window.location.replace() on the resulting page will execute a
    // javascript: URL instead of navigating. http(s) is the only scheme a
    // "redirect to a URL" feature should ever need.
    if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
      return c.json({ error: 'redirect target must be an http:// or https:// URL' }, 400)
    }
    // Store the normalized/percent-encoded form, not the raw attacker
    // string — .href can never contain a literal " or < that would let it
    // break out of the HTML attribute it's later embedded in
    // (interstitial.ts's <meta http-equiv="refresh" content="...url=...">).
    // This was exploitable: a target of https://evil.com/?x="><script>...
    // was stored and rendered verbatim, executing in the visitor's browser.
    target = parsedTarget.href
  }
  if (useTtlMinutes != null && !(useTtlMinutes > 0)) {
    return c.json({ error: 'useTtlMinutes must be a positive number' }, 400)
  }
  // Subdomain mode is the default when the field is omitted — matches the
  // admin UI's checkbox, which is framed as an opt-OUT ("use a path
  // instead"). Only an explicit `false` gets path-prefix mode; `??`, not
  // `||`, since `subdomain: false` must not fall through to the default.
  // Grafana links are always subdomain mode: Grafana's assets use absolute paths.
  // Strict mode forces path mode: share-<slug> hostnames are brand new to
  // every URL filter and get blocked as newly-observed domains.
  if (strict && type === 'grafana') {
    return c.json({ error: 'grafana links need their own subdomain and cannot use strict mode' }, 400)
  }
  const useSubdomain = strict ? false : type === 'grafana' ? true : (subdomain ?? true)

  const slug = requestedSlug?.trim() || genSlug()
  const slugErr = validateSlug(slug)
  if (slugErr) return c.json({ error: slugErr }, 400)
  const existing = db.prepare(`SELECT slug FROM links WHERE slug = ?`).get(slug)
  if (existing) return c.json({ error: 'slug already in use' }, 409)

  // Turn the Grafana share on before the link exists. If the insert below
  // somehow fails, the next sweep's reconcile removes the orphaned share.
  if (type === 'grafana') {
    try {
      await ensureShare(target)
      if (!label) label = await dashboardTitle(target).catch(() => undefined)
    } catch (err) {
      console.error('[grafana] share failed:', err)
      return c.json({ error: (err as Error).message || 'Could not share the dashboard' }, 502)
    }
  }

  const now = Date.now()
  const ttl = ttlMinutes && ttlMinutes > 0 ? ttlMinutes : DEFAULT_TTL_MINUTES
  const expiresAt = now + ttl * 60_000

  db.prepare(`
    INSERT INTO links (slug, type, label, target, hits, max_hits, created_at, ttl_minutes, use_ttl_minutes, expires_at, revoked, subdomain, strict)
    VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 0, ?, ?)
  `).run(slug, type, label || null, target, maxHits || null, now, ttl, useTtlMinutes || null, expiresAt, useSubdomain ? 1 : 0, strict ? 1 : 0)

  const link = db.prepare(`SELECT * FROM links WHERE slug = ?`).get(slug) as LinkRow

  if (link.subdomain) writeSubdomainRoute(link.slug)

  return c.json(toPublic(link), 201)
})

app.post('/api/links/upload', async (c) => {
  const form = await c.req.formData()
  const file = form.get('file') as File | null
  const label = (form.get('label') as string | null) || null
  const ttlMinutesRaw = form.get('ttlMinutes') as string | null
  const useTtlMinutesRaw = form.get('useTtlMinutes') as string | null
  const maxHitsRaw = form.get('maxHits') as string | null
  const requestedSlug = (form.get('slug') as string | null)?.trim()
  const strict = form.get('strict') === 'true'

  if (!file) return c.json({ error: 'file is required' }, 400)
  if (file.size > MAX_UPLOAD_BYTES) return c.json({ error: 'file too large' }, 413)
  const useTtlMinutes = useTtlMinutesRaw ? parseInt(useTtlMinutesRaw) : null
  if (useTtlMinutes != null && !(useTtlMinutes > 0)) {
    return c.json({ error: 'useTtlMinutes must be a positive number' }, 400)
  }

  const slug = requestedSlug || genSlug()
  const slugErr = validateSlug(slug)
  if (slugErr) return c.json({ error: slugErr }, 400)
  const existing = db.prepare(`SELECT slug FROM links WHERE slug = ?`).get(slug)
  if (existing) return c.json({ error: 'slug already in use' }, 409)

  const ext = path.extname(file.name)
  if (strict && STRICT_BLOCKED_EXT.has(ext.toLowerCase())) {
    return c.json({ error: `strict mode refuses ${ext} files; corporate filters block them. Send a PDF/image/text instead, or turn strict off.` }, 400)
  }
  const storedName = `${slug}${ext}`
  const buf = Buffer.from(await file.arrayBuffer())
  fs.writeFileSync(path.join(UPLOAD_DIR, storedName), buf)

  const now = Date.now()
  const ttlMinutes = ttlMinutesRaw ? parseInt(ttlMinutesRaw) : DEFAULT_TTL_MINUTES
  const maxHits = maxHitsRaw ? parseInt(maxHitsRaw) : null
  const expiresAt = now + (ttlMinutes > 0 ? ttlMinutes : DEFAULT_TTL_MINUTES) * 60_000

  db.prepare(`
    INSERT INTO links (slug, type, label, target, original_name, mime_type, size_bytes, hits, max_hits, created_at, ttl_minutes, use_ttl_minutes, expires_at, revoked, strict)
    VALUES (?, 'file', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 0, ?)
  `).run(slug, label, storedName, file.name, file.type || 'application/octet-stream', file.size, maxHits, now, ttlMinutes > 0 ? ttlMinutes : DEFAULT_TTL_MINUTES, useTtlMinutes, expiresAt, strict ? 1 : 0)

  const link = db.prepare(`SELECT * FROM links WHERE slug = ?`).get(slug) as LinkRow
  return c.json(toPublic(link), 201)
})

app.get('/api/links/:slug/log', (c) => {
  const slug = c.req.param('slug')
  const rows = db.prepare(`
    SELECT ip, user_agent, city, region, country, accessed_at FROM access_log
    WHERE slug = ? ORDER BY accessed_at DESC LIMIT 200
  `).all(slug)
  return c.json(rows)
})

app.get('/api/links/:slug/qr', async (c) => {
  const link = db.prepare(`SELECT * FROM links WHERE slug = ?`).get(c.req.param('slug')) as LinkRow | undefined
  if (!link) return c.json({ error: 'not found' }, 404)
  const png = await QRCode.toBuffer(linkUrl(link), { width: 256, margin: 1 })
  return c.body(new Uint8Array(png), 200, { 'Content-Type': 'image/png' })
})

app.delete('/api/links/:slug', (c) => {
  const ok = revokeLink(c.req.param('slug'))
  if (!ok) return c.json({ error: 'not found' }, 404)
  return c.json({ ok: true })
})

// ============================================================
// Public resolve — every link type resolves through this app now.
// redirect/file hits are logged directly; proxy links are reverse-proxied
// (see proxy.ts) with a countdown badge injected into HTML responses.
// ============================================================
function findActiveLink(slug: string): LinkRow | undefined {
  const link = db.prepare(`SELECT * FROM links WHERE slug = ?`).get(slug) as LinkRow | undefined
  if (!link || link.revoked) return undefined
  if (link.expires_at <= Date.now()) return undefined
  if (link.max_hits != null && link.hits >= link.max_hits) return undefined
  return link
}

// "proxy" (arbitrary host:port) and "swarm" (Swarm service DNS name:port)
// both reverse-proxy through proxy.ts identically — they only differ in how
// the target string was chosen (free text vs. the service picker).
function isProxyLike(type: LinkRow['type']): boolean {
  return type === 'proxy' || type === 'swarm'
}

function clientIp(c: any): string {
  const fwd = c.req.header('x-forwarded-for')
  if (fwd) return fwd.split(',')[0].trim()
  return c.req.header('x-real-ip') || 'unknown'
}

// Records one "visit" — increments hits, logs IP/UA (+ async geo), and on
// the first visit tightens expires_at if a use-based TTL is set. Called once
// per top-level page load, not per sub-resource (see proxy passthrough below,
// which calls this only for the top-level /:slug request).
function recordVisit(c: any, link: LinkRow) {
  const now = Date.now()
  const ip = clientIp(c)
  db.prepare(`UPDATE links SET hits = hits + 1 WHERE slug = ?`).run(link.slug)
  const { lastInsertRowid } = db.prepare(`INSERT INTO access_log (slug, ip, user_agent, accessed_at) VALUES (?, ?, ?, ?)`)
    .run(link.slug, ip, c.req.header('user-agent') || null, now)

  lookupGeo(ip).then((geo) => {
    if (!geo.city && !geo.region && !geo.country) return
    db.prepare(`UPDATE access_log SET city = ?, region = ?, country = ? WHERE id = ?`)
      .run(geo.city, geo.region, geo.country, lastInsertRowid)
  }).catch(() => {})

  if (link.hits === 0 && link.use_ttl_minutes != null) {
    const useDeadline = now + link.use_ttl_minutes * 60_000
    if (useDeadline < link.expires_at) {
      link.expires_at = useDeadline
      db.prepare(`UPDATE links SET expires_at = ? WHERE slug = ?`).run(useDeadline, link.slug)
    }
  }
}

// Grafana links in subdomain mode: serve the shared dashboard through proxy.ts
// (countdown badge, access log, Grafana's own URL never shown). The bare host
// redirects to the share page so Grafana's frontend router sees its own path.
async function grafanaProxy(c: any, link: LinkRow): Promise<Response> {
  const accessToken = shareTokenFor(link.target)
  if (!accessToken) return c.text('This dashboard is no longer shared.', 404)
  const url = new URL(c.req.url)
  const page = `/public-dashboards/${accessToken}`
  if (url.pathname === '/') return c.redirect(page, 302)
  const upstreamPath = grafanaProxyPath(url.pathname, accessToken)
  if (!upstreamPath || !['GET', 'HEAD', 'POST'].includes(c.req.method)) {
    console.warn(`[grafana-proxy] blocked ${c.req.method} ${url.pathname} on "${link.slug}"`)
    return c.text('Not found.', 404)
  }
  if (url.pathname === page) recordVisit(c, link)
  const headers = new Headers(c.req.raw.headers)
  scrubGrafanaRequestHeaders(headers)
  const hasBody = c.req.method === 'POST'
  const upstreamReq = new Request(new URL(upstreamPath + url.search, c.req.url), {
    method: c.req.method, headers,
    body: hasBody ? c.req.raw.body : undefined,
    // @ts-expect-error - required by undici when streaming a request body
    duplex: hasBody ? 'half' : undefined,
  })
  return proxyRequest(upstreamReq, '', { ...link, target: GRAFANA_HOSTPORT })
}

// Shared by both path-prefix mode (/:slug, prefix="/<slug>") and
// subdomain mode (prefix="" — the app owns the whole path there). Handles
// all four link types uniformly; recordVisit() is called exactly once per
// top-level visit regardless of which mode got us here.
async function resolveLink(c: any, link: LinkRow, prefix: string): Promise<Response> {
  if (!link.strict) return resolveLinkInner(c, link, prefix)
  const res = await resolveLinkInner(c, link, prefix)
  return applyStrictHeaders(res, { csp: link.type === 'file' })
}

async function resolveLinkInner(c: any, link: LinkRow, prefix: string): Promise<Response> {
  if (isProxyLike(link.type)) {
    recordVisit(c, link)
    return proxyRequest(c.req.raw, prefix, link)
  }

  recordVisit(c, link)

  if (link.type === 'grafana') {
    // Same badge-then-redirect page as "redirect", pointed at the live
    // Grafana share. The share is deleted when the link goes (grafana.ts).
    const url = shareUrlFor(link.target)
    if (!url) return c.text('This dashboard is no longer shared.', 404)
    return c.html(redirectBadgePage({ label: link.label, expiresAt: link.expires_at, redirectUrl: url }))
  }

  if (link.type === 'redirect' && link.strict) {
    // Strict: a plain 302. Auto-forwarding JS pages are a phishing signal.
    return new Response(null, { status: 302, headers: { Location: link.target, 'Cache-Control': 'no-store' } })
  }

  if (link.type === 'redirect') {
    // Not a real 302 — an HTML page carrying just the small corner badge
    // (same style as proxy links), which JS-navigates to the real target
    // almost immediately. A plain 302 has no document to put the badge on.
    return c.html(redirectBadgePage({
      label: link.label,
      expiresAt: link.expires_at,
      redirectUrl: link.target,
    }))
  }

  if (link.type === 'file') {
    const filePath = path.join(UPLOAD_DIR, link.target)
    if (!fs.existsSync(filePath)) return c.text('File is gone.', 404)
    const buf = fs.readFileSync(filePath)
    const filename = (link.original_name || link.target).replace(/"/g, '')
    // mime_type is whatever Content-Type the uploader's browser/client
    // declared in the multipart request — fully attacker-controlled, not
    // verified against the actual file bytes. Serving anything
    // HTML/SVG/XML-shaped as `inline` lets the browser render (and execute
    // script inside) an uploaded file on this domain — confirmed exploitable
    // via a file uploaded with Content-Type: text/html. Only allow `inline`
    // for a narrow allowlist of types that cannot carry executable content;
    // everything else forces a download instead of rendering, regardless of
    // what Content-Type was claimed at upload time.
    const inlineSafeTypes = new Set([
      'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/x-icon', 'image/bmp',
      'audio/mpeg', 'audio/ogg', 'audio/wav',
      'video/mp4', 'video/webm', 'video/ogg',
      'text/plain',
    ])
    const mimeType = link.mime_type || 'application/octet-stream'
    const disposition = inlineSafeTypes.has(mimeType) ? 'inline' : 'attachment'
    return c.body(new Uint8Array(buf), 200, {
      'Content-Type': mimeType,
      'Content-Disposition': `${disposition}; filename="${filename}"`,
      'X-Content-Type-Options': 'nosniff',
    })
  }

  return c.text('Not found.', 404)
}

app.get('/:slug', async (c) => {
  const slug = c.req.param('slug')
  const link = findActiveLink(slug)
  // Subdomain-mode links only resolve via their subdomain (see the Host-based
  // middleware above) — path-prefix at the bare domain doesn't apply to them.
  if (!link || link.subdomain) return c.text('This link has expired or does not exist.', 404)
  return resolveLink(c, link, `/${slug}`)
})

// Proxy passthrough for everything under /<slug>/* — this is also where the
// canonical shared URL (which always has a trailing slash, e.g. /testapp/)
// actually lands, since Hono's `/:slug` route only matches the bare path
// with no trailing slash. A request whose only "extra" path segment is the
// trailing slash itself (empty/`/` remainder) counts as the top-level visit;
// deeper paths (JS/CSS/images/API calls the page then loads) don't, so a
// page with 40 assets doesn't inflate the hit counter or fire 40 geo lookups.
app.all('/:slug/*', async (c) => {
  const slug = c.req.param('slug')
  const link = findActiveLink(slug)
  if (!link || !isProxyLike(link.type) || link.subdomain) return c.text('Not found.', 404)

  const url = new URL(c.req.url)
  const remainder = url.pathname.slice(`/${slug}`.length)
  if (remainder === '' || remainder === '/') {
    recordVisit(c, link)
  }

  const res = await proxyRequest(c.req.raw, `/${slug}`, link)
  return link.strict ? applyStrictHeaders(res) : res
})

startSweeper()
startMetricsServer()

const server = serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`LookLinks API listening on :${info.port}`)
})

// WebSocket upgrade passthrough for proxy links — needed for dev servers
// using HMR (Vite, webpack-dev-server, etc.) over the same port. Hono's
// fetch-based handler contract has no concept of upgrades, so this hooks
// directly into the underlying Node HTTP server @hono/node-server returns.
const wsProxy = httpProxy.createProxyServer({ ws: true, xfwd: true })
wsProxy.on('error', (err) => console.error('[proxy] websocket proxy error:', err))

server.on('upgrade', (req, socket, head) => {
  const host = req.headers.host || ''

  // Subdomain-mode link: matched by Host, path passes through untouched
  // (no /<slug> prefix to strip).
  const subdomainSlug = parseSubdomainSlug(host)
  if (subdomainSlug) {
    const link = findActiveLink(subdomainSlug)
    if (!link || !link.subdomain || !isProxyLike(link.type)) { socket.destroy(); return }
    wsProxy.ws(req, socket, head, { target: `http://${link.target}` })
    return
  }

  // Path-prefix mode: /<slug>/* — strip the prefix same as the HTTP path.
  const match = req.url?.match(/^\/([a-z0-9\-]{3,32})(\/.*)?$/i)
  if (!match) { socket.destroy(); return }
  const [, slug, rest = '/'] = match

  const link = findActiveLink(slug)
  if (!link || !isProxyLike(link.type) || link.subdomain) { socket.destroy(); return }

  req.url = rest
  wsProxy.ws(req, socket, head, { target: `http://${link.target}` })
})
