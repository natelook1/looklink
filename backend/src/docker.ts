import http from 'http'

// Talks to the Docker Engine API over the Unix socket to list Swarm services
// on proxy_stable, for the "swarm" link type's service picker. Read-only
// socket access (see stack/looklinks.yml) — this module only ever GETs.

const SOCKET_PATH = process.env.DOCKER_SOCKET || '/var/run/docker.sock'
const RELAY_NETWORK = process.env.SWARM_RELAY_NETWORK || 'proxy_stable'

export interface SwarmServiceOption {
  name: string          // full service DNS name, e.g. "arr-monitor_arr-monitor"
  port: number | null   // container-internal port, if discoverable from labels
}

function dockerGet(path: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCKET_PATH, path, method: 'GET' }, (res) => {
      let body = ''
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error(`Docker API ${path} -> ${res.statusCode}: ${body}`))
          return
        }
        try { resolve(JSON.parse(body)) } catch (e) { reject(e) }
      })
    })
    req.on('error', reject)
    req.end()
  })
}

// Pulls the Traefik loadbalancer port label if present (same convention this
// fleet already uses for Docker-label-routed services, e.g. Download Space
// Monitor's traefik.http.services.arr-monitor.loadbalancer.server.port) so
// the picker can suggest a port without you having to know it offhand.
function portFromLabels(labels: Record<string, string> | undefined): number | null {
  if (!labels) return null
  for (const [key, value] of Object.entries(labels)) {
    if (key.endsWith('.loadbalancer.server.port')) {
      const n = parseInt(value)
      if (!isNaN(n)) return n
    }
  }
  return null
}

export async function listSwarmServices(): Promise<SwarmServiceOption[]> {
  const networks = await dockerGet('/networks')
  const network = (networks as any[]).find((n) => n.Name === RELAY_NETWORK)
  if (!network) return []

  const services = await dockerGet('/services')
  const results: SwarmServiceOption[] = []

  for (const svc of services as any[]) {
    const networkTargets: string[] = (svc.Spec?.TaskTemplate?.Networks || []).map((n: any) => n.Target)
    if (!networkTargets.includes(network.Id)) continue

    results.push({
      name: svc.Spec?.Name,
      port: portFromLabels(svc.Spec?.Labels),
    })
  }

  return results.filter((s) => s.name).sort((a, b) => a.name.localeCompare(b.name))
}
