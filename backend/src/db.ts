import Database from 'better-sqlite3'
import fs from 'fs'
import path from 'path'

const DB_PATH = process.env.DB_PATH || '/data/looklinks.db'

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true })

export const db = new Database(DB_PATH)
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

db.exec(`
CREATE TABLE IF NOT EXISTS links (
  slug          TEXT PRIMARY KEY,
  type          TEXT NOT NULL,              -- 'proxy' | 'swarm' | 'redirect' | 'file' | 'grafana' (target = dashboard uid)
  label         TEXT,                       -- optional human note, e.g. "for Alex"
  target        TEXT NOT NULL,              -- host:port (proxy) | service-name:port (swarm) | URL (redirect) | filename on disk (file)
  original_name TEXT,                       -- original uploaded filename (file type only)
  mime_type     TEXT,                       -- uploaded file mime type (file type only)
  size_bytes    INTEGER,                    -- uploaded file size (file type only)
  hits          INTEGER NOT NULL DEFAULT 0,
  max_hits      INTEGER,                    -- optional: revoke after N visits
  created_at    INTEGER NOT NULL,
  ttl_minutes   INTEGER NOT NULL,            -- hard ceiling: expires_at = created_at + this, always
  use_ttl_minutes INTEGER,                   -- additional: on first hit, tighten expires_at to first_hit + this (if sooner)
  expires_at    INTEGER NOT NULL,            -- effective deadline; only ever moves earlier, never later
  revoked       INTEGER NOT NULL DEFAULT 0,
  subdomain     INTEGER NOT NULL DEFAULT 0   -- proxy/swarm only: 1 = share-<slug>.ROOT_DOMAIN via its own Traefik router, 0 = path-prefix at SHARE_DOMAIN/<slug>
);

CREATE INDEX IF NOT EXISTS idx_links_expires_at ON links(expires_at);

CREATE TABLE IF NOT EXISTS access_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  slug       TEXT NOT NULL,
  ip         TEXT,
  user_agent TEXT,
  city       TEXT,
  region     TEXT,
  country    TEXT,
  accessed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_access_log_slug ON access_log(slug);
`)

// Safe migration for databases created before the subdomain column existed.
try {
  db.exec(`ALTER TABLE links ADD COLUMN subdomain INTEGER NOT NULL DEFAULT 0`)
} catch {
  // column already exists — fine
}
// Strict mode: for visitors behind corporate URL filters. Path mode only (one
// stable, categorizable host), real 302s, no injected badge, no risky files.
try {
  db.exec(`ALTER TABLE links ADD COLUMN strict INTEGER NOT NULL DEFAULT 0`)
} catch {
  // column already exists — fine
}

export interface LinkRow {
  slug: string
  type: 'proxy' | 'swarm' | 'redirect' | 'file' | 'grafana'
  label: string | null
  target: string
  original_name: string | null
  mime_type: string | null
  size_bytes: number | null
  hits: number
  max_hits: number | null
  created_at: number
  ttl_minutes: number
  use_ttl_minutes: number | null
  expires_at: number
  revoked: number
  subdomain: number
  strict: number
}
