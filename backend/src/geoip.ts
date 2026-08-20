// Best-effort IP geolocation for the access log, using ip-api.com's free
// tier (no key, ~45 req/min limit — fine for a personal tool). Failures are
// swallowed; geo fields just stay null. Results are cached in memory for the
// life of the process since the same visitor IP hits a link repeatedly.

interface GeoResult {
  city: string | null
  region: string | null
  country: string | null
}

const cache = new Map<string, GeoResult>()
const NULL_RESULT: GeoResult = { city: null, region: null, country: null }

const PRIVATE_IP_RE = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|unknown$)/

export async function lookupGeo(ip: string): Promise<GeoResult> {
  if (!ip || PRIVATE_IP_RE.test(ip)) return NULL_RESULT
  const cached = cache.get(ip)
  if (cached) return cached

  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 2000)
    const res = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,city,regionName,country`, {
      signal: controller.signal,
    })
    clearTimeout(timeout)
    if (!res.ok) return NULL_RESULT
    const data = await res.json() as { status: string; city?: string; regionName?: string; country?: string }
    if (data.status !== 'success') return NULL_RESULT

    const result: GeoResult = {
      city: data.city || null,
      region: data.regionName || null,
      country: data.country || null,
    }
    cache.set(ip, result)
    return result
  } catch {
    return NULL_RESULT
  }
}
