import fs from 'fs'
import { db } from './db'

// "grafana" link type: share one Grafana dashboard read-only, without login,
// for as long as the link lives.
//
// Grafana's own "shared dashboards" feature (formerly public dashboards) does
// the actual sharing: a secret /public-dashboards/<accessToken> URL with no
// edit, no browse, no ad-hoc queries. LookLinks turns that share on when a
// link is created and deletes it again once no live link points at the
// dashboard, so the Grafana URL dies with the link instead of outliving it.
//
// Ownership: LookLinks only ever deletes shares it created (grafana_shares).
// A share someone set up by hand in Grafana is never adopted or removed; the
// create call refuses instead. Deletes that fail (Grafana down) stay in the
// table and are retried on every sweep, so a share can't leak past its link.
//
// Needs: GRAFANA_URL (how this container reaches Grafana's API), GRAFANA_PUBLIC_URL
// (the base URL visitors are sent to; that path must be reachable without your
// SSO), and a service-account token in the looklinks_grafana_token secret
// (or GRAFANA_TOKEN). The account needs permission to manage shared dashboards.

const GRAFANA_URL = (process.env.GRAFANA_URL || '').replace(/\/$/, '')
const GRAFANA_PUBLIC_URL = (process.env.GRAFANA_PUBLIC_URL || '').replace(/\/$/, '')

function token(): string {
  try {
    return fs.readFileSync('/run/secrets/looklinks_grafana_token', 'utf8').trim()
  } catch {
    return process.env.GRAFANA_TOKEN || ''
  }
}

export function grafanaEnabled(): boolean {
  return !!(GRAFANA_URL && GRAFANA_PUBLIC_URL && token())
}

db.exec(`
CREATE TABLE IF NOT EXISTS grafana_shares (
  dashboard_uid TEXT PRIMARY KEY,
  share_uid     TEXT NOT NULL,
  access_token  TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
`)

interface ShareRow { dashboard_uid: string; share_uid: string; access_token: string; created_at: number }

export const DASHBOARD_UID_RE = /^[A-Za-z0-9_\-]{1,64}$/

class GrafanaError extends Error {
  constructor(message: string, public status: number) { super(message) }
}

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(GRAFANA_URL + path, {
    method,
    headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  const text = await res.text()
  let data: any = text
  try { data = JSON.parse(text) } catch { /* not JSON */ }
  if (!res.ok) {
    const msg = typeof data === 'object' && data?.message ? data.message : String(text).slice(0, 200)
    throw new GrafanaError(`Grafana ${method} ${path.split('?')[0]} -> ${res.status}: ${msg}`, res.status)
  }
  return data
}

export async function listDashboards(): Promise<{ uid: string; title: string; folder: string }[]> {
  const rows = await api('GET', '/api/search?type=dash-db&limit=500')
  return (rows as any[]).map((d) => ({ uid: d.uid, title: d.title, folder: d.folderTitle || '' }))
}

export async function dashboardTitle(uid: string): Promise<string> {
  const d = await api('GET', `/api/dashboards/uid/${encodeURIComponent(uid)}`)
  return d?.dashboard?.title || uid
}

async function currentShare(uid: string): Promise<any | null> {
  try {
    const pd = await api('GET', `/api/dashboards/uid/${encodeURIComponent(uid)}/public-dashboards`)
    return pd && pd.uid ? pd : null
  } catch (e) {
    if (e instanceof GrafanaError && e.status === 404) return null
    throw e
  }
}

// Returns the access token for a live share of this dashboard, creating one
// if LookLinks doesn't already own one.
export async function ensureShare(uid: string): Promise<string> {
  const owned = db.prepare(`SELECT * FROM grafana_shares WHERE dashboard_uid = ?`).get(uid) as ShareRow | undefined
  const live = await currentShare(uid)

  if (owned) {
    if (live && live.uid === owned.share_uid) {
      if (!live.isEnabled) {
        await api('PATCH', `/api/dashboards/uid/${encodeURIComponent(uid)}/public-dashboards/${encodeURIComponent(live.uid)}`, { isEnabled: true })
      }
      return owned.access_token
    }
    // Removed or replaced in Grafana behind our back: forget it.
    db.prepare(`DELETE FROM grafana_shares WHERE dashboard_uid = ?`).run(uid)
  }
  if (live) {
    throw new Error('This dashboard already has a share that was set up in Grafana directly. Remove it there first; LookLinks only manages shares it creates.')
  }

  const pd = await api('POST', `/api/dashboards/uid/${encodeURIComponent(uid)}/public-dashboards`, {
    isEnabled: true,
    share: 'public',
    timeSelectionEnabled: true,
    annotationsEnabled: false,
  })
  if (!pd?.uid || !pd?.accessToken) throw new Error('Grafana did not return a share token')
  db.prepare(`INSERT INTO grafana_shares (dashboard_uid, share_uid, access_token, created_at) VALUES (?, ?, ?, ?)`)
    .run(uid, pd.uid, pd.accessToken, Date.now())
  console.log(`[grafana] shared dashboard ${uid}`)
  return pd.accessToken
}

export function shareUrlFor(uid: string): string | null {
  const row = db.prepare(`SELECT access_token FROM grafana_shares WHERE dashboard_uid = ?`).get(uid) as { access_token: string } | undefined
  return row ? `${GRAFANA_PUBLIC_URL}/public-dashboards/${row.access_token}` : null
}

// Delete every LookLinks-owned share that no live link points at any more.
// Called after each sweep and after a manual revoke. Failures stay queued.
let reconciling = false
export async function reconcileShares(): Promise<void> {
  if (reconciling || !grafanaEnabled()) return
  reconciling = true
  try {
    const orphans = db.prepare(`
      SELECT s.* FROM grafana_shares s
      WHERE NOT EXISTS (
        SELECT 1 FROM links l
        WHERE l.type = 'grafana' AND l.target = s.dashboard_uid AND l.revoked = 0
          AND l.expires_at > ? AND (l.max_hits IS NULL OR l.hits < l.max_hits)
      )
    `).all(Date.now()) as ShareRow[]
    for (const s of orphans) {
      try {
        await api('DELETE', `/api/dashboards/uid/${encodeURIComponent(s.dashboard_uid)}/public-dashboards/${encodeURIComponent(s.share_uid)}`)
      } catch (e) {
        if (!(e instanceof GrafanaError && e.status === 404)) {
          console.error(`[grafana] could not remove share for ${s.dashboard_uid}, will retry:`, (e as Error).message)
          continue
        }
      }
      db.prepare(`DELETE FROM grafana_shares WHERE dashboard_uid = ?`).run(s.dashboard_uid)
      console.log(`[grafana] removed share for dashboard ${s.dashboard_uid}`)
    }
  } finally {
    reconciling = false
  }
}

// ── Proxy mode ────────────────────────────────────────────────────────────────
// Subdomain links serve the shared dashboard through LookLinks itself (badge,
// access log, hidden Grafana URL) instead of redirecting to GRAFANA_PUBLIC_URL.
// Only the share's own paths are reachable; everything else 404s, so the link
// can't be used to browse the rest of Grafana.

export const GRAFANA_HOSTPORT = GRAFANA_URL.replace(/^https?:\/\//, '')

export function shareTokenFor(uid: string): string | null {
  const row = db.prepare(`SELECT access_token FROM grafana_shares WHERE dashboard_uid = ?`).get(uid) as { access_token: string } | undefined
  return row ? row.access_token : null
}

// Upstream path for a visitor path, or null if it isn't part of this share.
export function grafanaProxyPath(pathname: string, accessToken: string): string | null {
  const page = `/public-dashboards/${accessToken}`
  if (pathname === page || pathname.startsWith(page + '/')) return pathname
  if (pathname.startsWith(`/api/public/dashboards/${accessToken}/`) || pathname === `/api/public/dashboards/${accessToken}`) return pathname
  if (pathname.startsWith('/public/')) return pathname   // static build assets, fonts, images
  // Grafana 12+/13 frontend boot calls. Both are anonymous-safe: the flags
  // endpoint returns the static feature-flag set, and API discovery answers
  // 401 without a session. 404ing them makes the app fail to load
  // ("Grafana has failed to load its application files"), seen 2026-11-22
  // on Grafana 13.3.1.
  if (pathname === '/ofrep/v1/evaluate/flags' || pathname.startsWith('/ofrep/v1/evaluate/flags/')) return pathname
  if (pathname === '/apis/dashboard.grafana.app/' || pathname === '/apis/dashboard.grafana.app') return pathname
  return null
}

// Grafana runs an auth proxy that trusts identity headers from the overlay
// network this container sits on. A visitor's forged header must never reach
// it, nor any credential of theirs.
export function scrubGrafanaRequestHeaders(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    const n = name.toLowerCase()
    if (n.startsWith('x-authentik-') || n.startsWith('x-webauth') || n === 'x-forwarded-user'
        || n === 'authorization' || n === 'cookie' || n === 'x-grafana-org-id' || n === 'x-grafana-device-id') {
      headers.delete(name)
    }
  }
}
