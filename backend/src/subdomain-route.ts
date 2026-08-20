import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'

// Subdomain mode is the default for proxy/swarm/redirect links (file links
// are always path-based — see the README). Each subdomain-mode link gets its
// own Traefik router pointed at the LookLinks container itself, NOT at the
// target directly — same as path-prefix mode, just Host() instead of
// PathPrefix() as the routing key. This keeps the countdown badge and
// access logging working identically regardless of which mode a link uses.
//
// Hostname shape is `share-<slug>.ROOT_DOMAIN` (a single label under the
// bare root domain) rather than `<slug>.SHARE_DOMAIN` (which would be two
// levels deep, e.g. myapp.share.example.com). A single label is covered by
// the same wildcard cert and reverse-proxy/tunnel routing every other
// service on the root domain already uses — a second-level subdomain would
// need its own separate wildcard cert and explicit routing, which most
// setups (especially anything behind a tunnel with individually-configured
// public hostnames) won't have out of the box.

const DYNAMIC_DIR = process.env.TRAEFIK_DYNAMIC_DIR || '/traefik-dynamic'
const ROOT_DOMAIN = process.env.ROOT_DOMAIN || 'example.com'
const SUBDOMAIN_PREFIX = 'share-'
// Same host IP the app's own static route uses (see
// traefik-dynamic/looklinks-app.yml) — Traefik's file provider needs a real
// host IP, not 127.0.0.1, since Traefik runs in its own container network
// namespace where 127.0.0.1 means "Traefik's own container," not this host.
const APP_HOST_IP = process.env.APP_HOST_IP || '10.0.0.10'
// The Traefik router must target the *published host port* (see
// stack/looklinks.yml's `published: 3004`), not this container's own
// internal PORT (3000) — those are different numbers on purpose (host-mode
// port publishing). Reusing PORT here would send subdomain-mode traffic to
// whatever else is listening on the host's port 3000 instead of this app.
const APP_HOST_PORT = process.env.APP_HOST_PORT || '3004'

export function subdomainHost(slug: string): string {
  return `${SUBDOMAIN_PREFIX}${slug}.${ROOT_DOMAIN}`
}

// Inverse of subdomainHost() — pulls the slug back out of an incoming Host
// header, or returns null if it doesn't match the share-<slug>.ROOT_DOMAIN
// shape at all (e.g. a request for the bare root domain or an unrelated
// subdomain of ROOT_DOMAIN).
export function parseSubdomainSlug(host: string): string | null {
  const suffix = `.${ROOT_DOMAIN}`
  if (!host.startsWith(SUBDOMAIN_PREFIX) || !host.endsWith(suffix)) return null
  return host.slice(SUBDOMAIN_PREFIX.length, -suffix.length)
}

function fileFor(slug: string): string {
  return path.join(DYNAMIC_DIR, `looklinks-sub-${slug}.yml`)
}

export function writeSubdomainRoute(slug: string) {
  const routerName = `looklinks-sub-${slug}`
  const serviceName = `${routerName}-svc`

  const config = {
    http: {
      routers: {
        [routerName]: {
          rule: `Host(\`${subdomainHost(slug)}\`)`,
          entryPoints: ['websecure'],
          service: serviceName,
          priority: 50,
        },
      },
      services: {
        [serviceName]: {
          loadBalancer: {
            servers: [{ url: `http://${APP_HOST_IP}:${APP_HOST_PORT}` }],
          },
        },
      },
    },
  }

  fs.mkdirSync(DYNAMIC_DIR, { recursive: true })
  fs.writeFileSync(fileFor(slug), yaml.dump(config), 'utf8')
}

export function removeSubdomainRoute(slug: string) {
  try {
    fs.unlinkSync(fileFor(slug))
  } catch {
    // already gone — fine
  }
}
