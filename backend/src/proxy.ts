import { Agent } from 'undici'
import type { LinkRow } from './db'

// Reverse-proxies proxy-type links through this app (rather than Traefik
// routing straight to the target) so a countdown badge can be injected into
// HTML responses. Trades a small amount of latency and complexity for a
// visible "this link expires in X" notice on the main use case.

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host',
])

const SHARE_DOMAIN = process.env.SHARE_DOMAIN || 'share.example.com'

// Ports that are conventionally HTTPS-only on internal admin UIs (Proxmox's
// 8006 being a common example). Anything not in this list defaults to plain
// http://, which covers the vast majority of "point this at my dev server"
// targets this tool is built for.
const HTTPS_PORTS = new Set(['443', '8006', '8443'])

function targetScheme(hostPort: string): 'http' | 'https' {
  const port = hostPort.split(':')[1]
  return port && HTTPS_PORTS.has(port) ? 'https' : 'http'
}

// Internal targets are typically self-signed (Proxmox, homelab dashboards,
// etc.) — same rationale as Traefik's own insecure-transport serversTransport
// override for these nodes. This is a LAN-only reverse proxy for links you
// created yourself, not a public-internet client, so skipping verification
// here doesn't carry the same risk it would in a general-purpose proxy.
const insecureAgent = new Agent({ connect: { rejectUnauthorized: false } })

function stripHopByHop(headers: Headers) {
  for (const h of HOP_BY_HOP) headers.delete(h)
}

export function countdownSnippet(expiresAt: number, label: string | null): string {
  const safeLabel = label ? label.replace(/[<>&"]/g, '') : ''
  // Absolute URL — this badge gets injected into arbitrary proxied pages,
  // so a relative path would resolve against the proxied app's own origin.
  const logoUrl = `https://${SHARE_DOMAIN}/_looklinks-logo.png`
  return `
<div id="looklinks-countdown" style="position:fixed;bottom:12px;right:12px;left:12px;z-index:2147483647;
  display:flex;align-items:center;gap:8px;
  background:#171a21;color:#e6e9ef;border:1px solid #262b36;border-radius:8px;
  padding:6px 12px 6px 6px;font:12px -apple-system,Segoe UI,Roboto,sans-serif;
  box-shadow:0 4px 16px rgba(0,0,0,.4);opacity:.92;pointer-events:none;
  max-width:280px;margin-left:auto;overflow-wrap:break-word;box-sizing:border-box;">
  <img src="${logoUrl}" alt="" width="20" height="20" style="border-radius:5px;flex-shrink:0;">
  <span>Temporary link${safeLabel ? ' · ' + safeLabel : ''} · <span id="looklinks-time-left"></span></span>
</div>
<script>
(function() {
  var expiresAt = ${expiresAt};
  var el = document.getElementById('looklinks-time-left');
  function fmt() {
    var ms = expiresAt - Date.now();
    if (ms <= 0) { el.textContent = 'expired'; return; }
    var s = Math.floor(ms / 1000);
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    el.textContent = (h > 0 ? h + 'h ' + m + 'm left' : m > 0 ? m + 'm ' + sec + 's left' : sec + 's left');
  }
  fmt();
  setInterval(fmt, 1000);
})();
</script>`
}

async function rewriteHtml(upstream: Response, headers: Headers, link: LinkRow): Promise<Response> {
  const html = await upstream.text()
  const snippet = countdownSnippet(link.expires_at, link.label)
  const rewritten = html.includes('</body>')
    ? html.replace('</body>', `${snippet}</body>`)
    : html + snippet

  const body = Buffer.from(rewritten, 'utf-8')
  headers.set('content-length', String(body.byteLength))
  // upstream.text() already transparently decoded any gzip/br encoding —
  // the header would now lie about the (unencoded) bytes we're sending.
  headers.delete('content-encoding')

  return new Response(new Uint8Array(body), { status: upstream.status, headers })
}

export async function proxyRequest(req: Request, prefix: string, link: LinkRow): Promise<Response> {
  const url = new URL(req.url)
  const remainingPath = url.pathname.slice(prefix.length) || '/'
  const scheme = targetScheme(link.target)
  const target = new URL(remainingPath + url.search, `${scheme}://${link.target}`)

  const reqHeaders = new Headers(req.headers)
  reqHeaders.set('host', link.target)
  stripHopByHop(reqHeaders)

  const hasBody = !['GET', 'HEAD'].includes(req.method)

  let upstream: Response
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers: reqHeaders,
      body: hasBody ? req.body : undefined,
      // @ts-expect-error - required by undici when streaming a request body
      duplex: hasBody ? 'half' : undefined,
      redirect: 'manual',
      dispatcher: scheme === 'https' ? insecureAgent : undefined,
    })
  } catch (err) {
    console.error(`[proxy] upstream unreachable for "${link.slug}" (${link.target}):`, err)
    return new Response('The app behind this link is unreachable right now.', { status: 502 })
  }

  const respHeaders = new Headers(upstream.headers)
  stripHopByHop(respHeaders)
  // Set-Cookie from the proxied app would otherwise land scoped to this
  // app's domain (share.example.com or a share-<slug> subdomain) instead
  // of the target's real origin — confusing at best, and a real risk if the
  // target's session cookie isn't HttpOnly (readable by any script running
  // on this shared domain, including a future page on a different link).
  // This is a "show off a WIP app" tool, not a session-preserving proxy;
  // dropping cookies means the target app just won't remember a login
  // across the proxy link, which is a much less surprising failure mode
  // than a leaked/misscoped cookie.
  respHeaders.delete('set-cookie')

  // redirect: 'manual' means 3xx responses pass through with their original
  // Location header intact — but that Location points at the target's own
  // internal address/scheme (e.g. http://10.0.0.20:8080/login), which
  // is meaningless (and often unreachable) to the browser on the other end
  // of this proxy. Rewrite it to the same host:prefix the visitor is
  // actually using, same idea as the countdown badge needing an absolute
  // URL back to *this* app rather than the target's.
  const location = respHeaders.get('location')
  if (location) {
    try {
      const targetOrigin = `${scheme}://${link.target}`
      const resolved = new URL(location, target)
      if (resolved.origin === targetOrigin) {
        respHeaders.set('location', prefix + resolved.pathname + resolved.search + resolved.hash)
      }
      // else: Location points somewhere else entirely (an external OAuth
      // provider, say) — leave it untouched, that's a real destination.
    } catch {
      // Malformed Location header from upstream — pass it through as-is
      // rather than guessing.
    }
  }

  const contentType = upstream.headers.get('content-type') || ''
  if (contentType.includes('text/html') && !link.strict) {
    return rewriteHtml(upstream, respHeaders, link)
  }

  // undici's fetch() transparently decompresses gzip/br responses — the
  // upstream.body stream is already plain bytes — but the original
  // content-encoding header (and the content-length declared for the
  // *compressed* body) are still sitting in respHeaders. Left in place, the
  // browser tries to gunzip/brotli-decode plaintext and fails with
  // ERR_CONTENT_DECODING_FAILED on every sub-resource — confirmed live
  // against Homarr/Homepage (Next.js apps compress by default). The HTML
  // path already stripped content-encoding (line ~82) since it re-derives
  // content-length from the rewritten body anyway; this path wasn't
  // rewriting anything so both headers were left stale. Deleting
  // content-length here lets undici/Node set the correct one for the
  // actual (decompressed) stream being sent — chunked transfer-encoding is
  // also an option but this is simpler for a stream whose length undici
  // already knows once buffered by the runtime's outgoing response logic.
  respHeaders.delete('content-encoding')
  respHeaders.delete('content-length')

  return new Response(upstream.body, { status: upstream.status, headers: respHeaders })
}
