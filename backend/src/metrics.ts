import http from 'http'
import { db, LinkRow } from './db'

// Prometheus exposition on a separate port (METRICS_PORT, default 9464).
// The stack does not publish it, so only the proxy_stable overlay (Prometheus)
// can reach it; Traefik never routes here. Everything is read from SQLite at
// scrape time, so there is no in-process state to lose on restart.

const METRICS_PORT = parseInt(process.env.METRICS_PORT || '9464')

function esc(v: string | number | null | undefined): string {
  return String(v ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')
}

function labels(obj: Record<string, string | number | null | undefined>): string {
  return '{' + Object.entries(obj).map(([k, v]) => `${k}="${esc(v)}"`).join(',') + '}'
}

export function renderMetrics(): string {
  const now = Date.now()
  const out: string[] = []
  const metric = (name: string, type: string, help: string) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`)
  }

  // Active = not revoked, not expired, not out of hits. Same rule as findActiveLink().
  const active = db.prepare(`
    SELECT * FROM links
    WHERE revoked = 0 AND expires_at > ? AND (max_hits IS NULL OR hits < max_hits)
  `).all(now) as LinkRow[]

  const linkLabels = (l: LinkRow) => labels({
    slug: l.slug, type: l.type, label: l.label || '', strict: l.strict ? 'true' : 'false',
    mode: l.subdomain ? 'subdomain' : 'path',
  })

  metric('looklinks_link_info', 'gauge', 'One series per active link (value 1), carrying its metadata.')
  for (const l of active) out.push(`looklinks_link_info${linkLabels(l)} 1`)

  metric('looklinks_link_hits', 'gauge', 'Top-level visits recorded for an active link.')
  for (const l of active) out.push(`looklinks_link_hits${linkLabels(l)} ${l.hits}`)

  metric('looklinks_link_max_hits', 'gauge', 'Visit cap for an active link (absent when unlimited).')
  for (const l of active) if (l.max_hits != null) out.push(`looklinks_link_max_hits${linkLabels(l)} ${l.max_hits}`)

  metric('looklinks_link_expires_in_seconds', 'gauge', 'Seconds until an active link expires.')
  for (const l of active) out.push(`looklinks_link_expires_in_seconds${linkLabels(l)} ${Math.round((l.expires_at - now) / 1000)}`)

  metric('looklinks_link_age_seconds', 'gauge', 'Seconds since an active link was created.')
  for (const l of active) out.push(`looklinks_link_age_seconds${linkLabels(l)} ${Math.round((now - l.created_at) / 1000)}`)

  metric('looklinks_link_file_bytes', 'gauge', 'Size of the uploaded file behind an active file link.')
  for (const l of active) if (l.size_bytes != null) out.push(`looklinks_link_file_bytes${linkLabels(l)} ${l.size_bytes}`)

  // Visitor breakdown for active links only; finished links drop out so the
  // label set stays bounded by however many links are live.
  const slugs = active.map((l) => l.slug)
  if (slugs.length) {
    const ph = slugs.map(() => '?').join(',')
    metric('looklinks_link_visits_by_country', 'gauge', 'Visits to an active link, by visitor country.')
    const byCountry = db.prepare(`
      SELECT slug, COALESCE(country, 'unknown') AS country, COUNT(*) AS n
      FROM access_log WHERE slug IN (${ph}) GROUP BY slug, country
    `).all(...slugs) as { slug: string; country: string; n: number }[]
    for (const r of byCountry) out.push(`looklinks_link_visits_by_country${labels({ slug: r.slug, country: r.country })} ${r.n}`)

    metric('looklinks_link_unique_visitors', 'gauge', 'Distinct visitor IPs for an active link.')
    const uniq = db.prepare(`
      SELECT slug, COUNT(DISTINCT ip) AS n FROM access_log WHERE slug IN (${ph}) GROUP BY slug
    `).all(...slugs) as { slug: string; n: number }[]
    for (const r of uniq) out.push(`looklinks_link_unique_visitors${labels({ slug: r.slug })} ${r.n}`)

    metric('looklinks_link_last_visit_timestamp_seconds', 'gauge', 'Unix time of the most recent visit to an active link.')
    const last = db.prepare(`
      SELECT slug, MAX(accessed_at) AS t FROM access_log WHERE slug IN (${ph}) GROUP BY slug
    `).all(...slugs) as { slug: string; t: number }[]
    for (const r of last) out.push(`looklinks_link_last_visit_timestamp_seconds${labels({ slug: r.slug })} ${Math.round(r.t / 1000)}`)
  }

  // Fleet-wide counts. The sweeper prunes rows, so these are gauges.
  metric('looklinks_links_active', 'gauge', 'Active links by type.')
  const byType = new Map<string, number>()
  for (const l of active) byType.set(l.type, (byType.get(l.type) || 0) + 1)
  for (const t of ['proxy', 'swarm', 'redirect', 'file', 'grafana']) {
    out.push(`looklinks_links_active${labels({ type: t })} ${byType.get(t) || 0}`)
  }

  metric('looklinks_links_stored', 'gauge', 'Link rows still in the database, by type (active and finished).')
  const created = db.prepare(`SELECT type, COUNT(*) AS n FROM links GROUP BY type`).all() as { type: string; n: number }[]
  for (const r of created) out.push(`looklinks_links_stored${labels({ type: r.type })} ${r.n}`)

  metric('looklinks_visits_logged', 'gauge', 'Visit rows in the access log (pruned when a link ends).')
  const total = db.prepare(`SELECT COUNT(*) AS n FROM access_log`).get() as { n: number }
  out.push(`looklinks_visits_logged ${total.n}`)

  return out.join('\n') + '\n'
}

export function startMetricsServer() {
  http.createServer((req, res) => {
    if (req.url !== '/metrics') { res.writeHead(404); res.end(); return }
    try {
      const body = renderMetrics()
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' })
      res.end(body)
    } catch (err) {
      console.error('[metrics] render failed:', err)
      res.writeHead(500); res.end()
    }
  }).listen(METRICS_PORT, () => console.log(`LookLinks metrics listening on :${METRICS_PORT}`))
}
