import fs from 'fs'
import path from 'path'
import { db, LinkRow } from './db'
import { removeSubdomainRoute } from './subdomain-route'
import { reconcileShares } from './grafana'

const UPLOAD_DIR = process.env.UPLOAD_DIR || '/data/uploads'

function reap(link: LinkRow) {
  if (link.type === 'file') {
    try {
      fs.unlinkSync(path.join(UPLOAD_DIR, link.target))
    } catch {
      // already gone — fine
    }
  }
  // proxy/swarm links in path-prefix mode need no extra cleanup — they're
  // reverse-proxied through this app on request (see proxy.ts). Subdomain
  // mode is the exception: it owns a per-link Traefik router that has to be
  // torn down explicitly (see subdomain-route.ts).
  if (link.subdomain) {
    removeSubdomainRoute(link.slug)
  }
  db.prepare(`DELETE FROM links WHERE slug = ?`).run(link.slug)
  db.prepare(`DELETE FROM access_log WHERE slug = ?`).run(link.slug)
}

// Expired or revoked links, or links that hit their max_hits cap.
export function sweepExpired() {
  const now = Date.now()
  const rows = db.prepare(`
    SELECT * FROM links
    WHERE revoked = 1
       OR expires_at <= ?
       OR (max_hits IS NOT NULL AND hits >= max_hits)
  `).all(now) as LinkRow[]

  for (const link of rows) {
    reap(link)
    console.log(`[sweep] reaped ${link.type} link "${link.slug}"`)
  }
  // Grafana shares are removed out-of-band (a network call that may fail),
  // after the link rows are gone. Runs every sweep, not only when something
  // was reaped, so a failed delete gets retried.
  reconcileShares().catch((e) => console.error('[grafana] reconcile failed:', e))
}

export function startSweeper(intervalMs = 30_000) {
  sweepExpired()
  setInterval(sweepExpired, intervalMs)
}

export function revokeLink(slug: string): boolean {
  const link = db.prepare(`SELECT * FROM links WHERE slug = ?`).get(slug) as LinkRow | undefined
  if (!link) return false
  reap(link)
  if (link.type === 'grafana') reconcileShares().catch((e) => console.error('[grafana] reconcile failed:', e))
  return true
}
