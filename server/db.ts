import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
export const FILES_DIR = path.join(DATA_DIR, 'files');
export const THUMBS_DIR = path.join(DATA_DIR, 'thumbs');
export const PHOTOS_DIR = path.join(DATA_DIR, 'photos');
export const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups'));
for (const d of [DATA_DIR, FILES_DIR, THUMBS_DIR, PHOTOS_DIR]) fs.mkdirSync(d, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'printdeck.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS printers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, model TEXT NOT NULL DEFAULT 'P1S',
  ip TEXT NOT NULL, serial TEXT NOT NULL, access_code TEXT NOT NULL,
  camera TEXT NOT NULL DEFAULT 'auto', enabled INTEGER NOT NULL DEFAULT 1,
  power_watts REAL NOT NULL DEFAULT 120, hourly_rate REAL NOT NULL DEFAULT 0,
  print_hours REAL NOT NULL DEFAULT 0, notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS spools (
  id INTEGER PRIMARY KEY, brand TEXT, material TEXT NOT NULL DEFAULT 'PLA', name TEXT,
  color_name TEXT, color_hex TEXT DEFAULT '#888888',
  initial_g REAL NOT NULL DEFAULT 1000, remaining_g REAL NOT NULL DEFAULT 1000,
  price REAL NOT NULL DEFAULT 0, low_g REAL NOT NULL DEFAULT 150,
  location TEXT, purchased_at TEXT, notes TEXT, archived INTEGER NOT NULL DEFAULT 0,
  printer_id INTEGER REFERENCES printers(id) ON DELETE SET NULL, ams_id INTEGER, tray_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, size INTEGER NOT NULL,
  path TEXT NOT NULL, thumb TEXT, tags TEXT NOT NULL DEFAULT '',
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  printable INTEGER NOT NULL DEFAULT 0, plates TEXT NOT NULL DEFAULT '[]', notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT, phone TEXT, address TEXT, notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY, number TEXT, title TEXT NOT NULL,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'quote', due_date TEXT, vat_rate REAL NOT NULL DEFAULT 25,
  notes TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  description TEXT NOT NULL, qty REAL NOT NULL DEFAULT 1, unit_price REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL,
  printer_id INTEGER REFERENCES printers(id) ON DELETE SET NULL,
  file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'queued', source TEXT NOT NULL DEFAULT 'app',
  position INTEGER NOT NULL DEFAULT 0, plate INTEGER NOT NULL DEFAULT 1,
  ams_mapping TEXT, options TEXT, ams_snapshot TEXT, progress REAL NOT NULL DEFAULT 0,
  queued_at TEXT NOT NULL DEFAULT (datetime('now')), started_at TEXT, finished_at TEXT,
  duration_s REAL NOT NULL DEFAULT 0, filament_g REAL NOT NULL DEFAULT 0,
  filament_cost REAL NOT NULL DEFAULT 0, energy_cost REAL NOT NULL DEFAULT 0,
  machine_cost REAL NOT NULL DEFAULT 0, total_cost REAL NOT NULL DEFAULT 0,
  usage_source TEXT, notes TEXT
);
CREATE TABLE IF NOT EXISTS job_filaments (
  id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  spool_id INTEGER REFERENCES spools(id) ON DELETE SET NULL,
  label TEXT, grams REAL NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS parts (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT, qty REAL NOT NULL DEFAULT 0,
  min_qty REAL NOT NULL DEFAULT 0, price REAL NOT NULL DEFAULT 0, location TEXT,
  compatible TEXT, notes TEXT
);

CREATE TABLE IF NOT EXISTS maintenance_tasks (
  id INTEGER PRIMARY KEY, printer_id INTEGER NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
  name TEXT NOT NULL, interval_hours REAL, interval_days REAL,
  last_done_at TEXT, last_done_hours REAL NOT NULL DEFAULT 0, notes TEXT
);
CREATE TABLE IF NOT EXISTS maintenance_log (
  id INTEGER PRIMARY KEY, printer_id INTEGER REFERENCES printers(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES maintenance_tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL, done_at TEXT NOT NULL DEFAULT (datetime('now')),
  print_hours REAL NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
  part_id INTEGER REFERENCES parts(id) ON DELETE SET NULL, part_qty REAL, notes TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_printer ON jobs(printer_id);
`);

/** Adds a column to an existing database when upgrading from an older version. */
export function addColumn(table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as any[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
addColumn('jobs', 'thumb', 'TEXT');
addColumn('jobs', 'plate_info', 'TEXT');
addColumn('jobs', 'fail_reason', 'TEXT');
addColumn('jobs', 'end_layer', 'TEXT');
addColumn('jobs', 'start_at', 'TEXT');
addColumn('jobs', 'scheduled_at', 'TEXT');
addColumn('jobs', 'schedule_note', 'TEXT');
addColumn('spools', 'rfid_uuid', 'TEXT');
addColumn('jobs', 'reviewed', 'INTEGER NOT NULL DEFAULT 1');
addColumn('printers', 'plate_clear', 'INTEGER NOT NULL DEFAULT 1');
addColumn('order_items', 'file_id', 'INTEGER REFERENCES files(id) ON DELETE SET NULL');
addColumn('spools', 'buy_url', 'TEXT');
addColumn('spools', 'no_reorder', 'INTEGER NOT NULL DEFAULT 0');
// Photos, timelapses, failure watch and measured energy
addColumn('jobs', 'snapshot', 'TEXT');
addColumn('jobs', 'timelapse', 'TEXT');
addColumn('jobs', 'watch_note', 'TEXT');
addColumn('jobs', 'energy_kwh', 'REAL');
addColumn('jobs', 'energy_start', 'REAL');
addColumn('printers', 'timelapse', 'INTEGER NOT NULL DEFAULT 0');
addColumn('printers', 'watch', 'INTEGER NOT NULL DEFAULT 0');
addColumn('printers', 'plug_type', 'TEXT');
addColumn('printers', 'plug_host', 'TEXT');
// Drying and weighing
addColumn('spools', 'dried_at', 'TEXT');
addColumn('spools', 'empty_g', 'REAL');
// File versions and project parts lists
addColumn('files', 'version_of', 'INTEGER');
addColumn('files', 'version', 'INTEGER NOT NULL DEFAULT 1');
addColumn('files', 'project_qty', 'REAL NOT NULL DEFAULT 1');
addColumn('orders', 'public_token', 'TEXT');
// Filament picked by hand for a queued print, and which plate an order item needs (empty means all of them)
addColumn('jobs', 'filament_choice', 'TEXT');
addColumn('order_items', 'plate', 'INTEGER');
// Projects: what counts as one complete product (a set of plates and bought parts), and the builds that make it.
addColumn('files', 'is_current', 'INTEGER NOT NULL DEFAULT 1');
addColumn('files', 'version_note', 'TEXT');
addColumn('projects', 'auto', 'INTEGER NOT NULL DEFAULT 0'); // made for a file, not by hand
addColumn('projects', 'cover_id', 'INTEGER');
for (const c of ['category', 'stage', 'tags', 'link', 'licence', 'location']) addColumn('projects', c, 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS sets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL, auto INTEGER NOT NULL DEFAULT 0, price REAL, stock REAL NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0
);
-- file_root is the number of a file's first version: a set always means the version in use.
CREATE TABLE IF NOT EXISTS set_items (
  id INTEGER PRIMARY KEY, set_id INTEGER NOT NULL REFERENCES sets(id) ON DELETE CASCADE,
  file_root INTEGER NOT NULL, plate INTEGER NOT NULL DEFAULT 1, qty REAL NOT NULL DEFAULT 1, pieces REAL NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS set_parts (
  set_id INTEGER NOT NULL REFERENCES sets(id) ON DELETE CASCADE, part_id INTEGER NOT NULL REFERENCES parts(id) ON DELETE CASCADE,
  qty REAL NOT NULL DEFAULT 1, PRIMARY KEY (set_id, part_id)
);
CREATE TABLE IF NOT EXISTS builds (
  id INTEGER PRIMARY KEY AUTOINCREMENT, number INTEGER NOT NULL, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  set_id INTEGER REFERENCES sets(id) ON DELETE SET NULL, set_name TEXT NOT NULL,
  order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active', qty INTEGER NOT NULL DEFAULT 1, made INTEGER NOT NULL DEFAULT 0,
  items TEXT NOT NULL DEFAULT '[]', parts TEXT NOT NULL DEFAULT '[]', parts_taken TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')), finished_at TEXT
);
CREATE TABLE IF NOT EXISTS reservations (
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE, set_id INTEGER NOT NULL REFERENCES sets(id) ON DELETE CASCADE,
  qty REAL NOT NULL, unit_cost REAL NOT NULL DEFAULT 0, PRIMARY KEY (order_id, set_id)
);
CREATE TABLE IF NOT EXISTS photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL, type TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
addColumn('jobs', 'build_id', 'INTEGER REFERENCES builds(id) ON DELETE SET NULL');
addColumn('jobs', 'build_item', 'INTEGER');
addColumn('order_items', 'set_id', 'INTEGER REFERENCES sets(id) ON DELETE SET NULL');
addColumn('orders', 'stock_taken', 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_build ON jobs(build_id); CREATE INDEX IF NOT EXISTS idx_jobs_file ON jobs(file_id)');
// Several users. The first password set up is the owner's; others are added under Settings.
db.exec(`CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer', created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
addColumn('sessions', 'user_id', 'INTEGER');

const clean = (p: any[]) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
export const all = (sql: string, ...p: any[]): any[] => db.prepare(sql).all(...clean(p)) as any[];
export const get = (sql: string, ...p: any[]): any => db.prepare(sql).get(...clean(p));
export const run = (sql: string, ...p: any[]) => db.prepare(sql).run(...clean(p));

export function tx<T>(fn: () => T): T {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const DEFAULTS: Record<string, string> = {
  currency: 'SEK',
  kwh_price: '1.50',
  vat_rate: '25',
  markup_pct: '50',
  notify_done: '1',
  notify_failed: '1',
  notify_low: '1',
  auto_spools: '1',
  inbox_queue: '1',
  auto_dispatch: '0',
  labour_rate: '0',
  dry_limits: 'PLA:60, PETG:30, ABS:60, ASA:60, TPU:14, PA:7, PC:14, PVA:3',
  backup_auto: '1',
  backup_keep: '7',
  backup_files: '0',
};
export function getSettings(): Record<string, string> {
  const out = { ...DEFAULTS };
  for (const r of all("SELECT key, value FROM settings WHERE key NOT LIKE 'secret_%'")) out[r.key] = r.value;
  return out;
}
export const getSetting = (k: string): string | undefined => get('SELECT value FROM settings WHERE key = ?', k)?.value ?? DEFAULTS[k];
export const setSetting = (k: string, v: string) =>
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, v);
