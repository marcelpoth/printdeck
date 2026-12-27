import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { all, get, run, getSetting, DATA_DIR, FILES_DIR, THUMBS_DIR } from './db.ts';
import { parse3mf } from './threemf.ts';

export const kindOf = (name: string) => {
  const n = name.toLowerCase();
  if (n.endsWith('.3mf')) return '3mf';
  if (n.endsWith('.gcode') || n.endsWith('.bgcode')) return 'gcode';
  return ['stl', 'step', 'stp', 'obj', 'scad', 'f3d'].find((e) => n.endsWith('.' + e)) ?? 'other';
};
export const cleanName = (name: string) => path.basename(name || 'file').replace(/[\x00-\x1f\\/]/g, '_');
/** A new, unique place in the library's storage for a file with this name. */
export const storagePath = (name: string) => path.join(FILES_DIR, `${Date.now()}-${randomBytes(4).toString('hex')}${path.extname(name).toLowerCase()}`);

/** Registers a file that is already in the library's storage: reads its slicer data and cover image. */
export async function addFile(stored: string, name: string, projectId: number | null = null): Promise<number> {
  const kind = kindOf(name);
  let info = { plates: [] as any[], printable: false, thumbnail: null as Buffer | null };
  if (kind === '3mf') info = await parse3mf(stored).catch(() => info);
  const id = Number(
    run('INSERT INTO files (name, kind, size, path, printable, plates, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)', name, kind, fs.statSync(stored).size, stored, info.printable, JSON.stringify(info.plates), projectId).lastInsertRowid,
  );
  if (info.thumbnail) {
    const thumb = path.join(THUMBS_DIR, `${id}.png`);
    fs.writeFileSync(thumb, info.thumbnail);
    run('UPDATE files SET thumb = ? WHERE id = ?', thumb, id);
  }
  return id;
}

/** Moves a file into the library, or returns the copy that is already there (same name and size). */
export async function adoptFile(source: string, name: string): Promise<number> {
  const existing = get('SELECT id FROM files WHERE name = ? AND size = ? ORDER BY id DESC LIMIT 1', name, fs.statSync(source).size);
  if (existing) {
    fs.rmSync(source, { force: true });
    return existing.id;
  }
  const stored = storagePath(name);
  try {
    fs.renameSync(source, stored);
  } catch {
    fs.copyFileSync(source, stored); // another disk or share
    fs.rmSync(source, { force: true });
  }
  return addFile(stored, name);
}

export function queueFile(fileId: number, extra: { printer_id?: number | null; order_id?: number | null; plate?: number } = {}): number {
  const file = get('SELECT * FROM files WHERE id = ?', fileId);
  const pos = get("SELECT COALESCE(MAX(position), 0) + 1 p FROM jobs WHERE status = 'queued'").p;
  // What worked last time for this file is used again: the plate and the start options. The printer is left open so
  // that whichever suitable printer is free can take it.
  const last = get("SELECT plate, options FROM jobs WHERE file_id = ? AND status = 'done' ORDER BY finished_at DESC LIMIT 1", fileId);
  const plate = extra.plate || last?.plate || JSON.parse(file.plates)[0]?.index || 1;
  return Number(
    run('INSERT INTO jobs (name, file_id, printer_id, order_id, plate, position, options) VALUES (?, ?, ?, ?, ?, ?, ?)', file.name.replace(/(\.gcode)?\.3mf$/i, ''), fileId, extra.printer_id ?? null, extra.order_id ?? null, plate, pos, last?.options ?? null).lastInsertRowid,
  );
}

// ---------- Inbox folder ----------
// Files saved into this folder (for example from the slicer, over a network share) are taken into the library.
export const INBOX_DIR = process.env.INBOX_DIR || path.join(DATA_DIR, 'inbox');
const SETTLE_MS = 4000;
const seen = new Map<string, string>(); // name -> size and time at the last look
const failed = new Map<string, string>();
let scanning = false;

/** Handles files in the inbox that are not models, such as batches of to-dos. Returns what was done, or null to leave the file to the library. */
type InboxHandler = (file: string, name: string) => Promise<string | null>;

export async function scanInbox(handle?: InboxHandler) {
  if (scanning) return;
  scanning = true;
  try {
    fs.mkdirSync(INBOX_DIR, { recursive: true });
    const names = fs.readdirSync(INBOX_DIR, { withFileTypes: true }).filter((e) => e.isFile() && !/^[.~]|\.(tmp|part|crdownload)$/i.test(e.name)).map((e) => e.name);
    for (const k of seen.keys()) if (!names.includes(k)) seen.delete(k);
    for (const name of names) {
      const full = path.join(INBOX_DIR, name);
      const st = fs.statSync(full);
      const mark = `${st.size}:${st.mtimeMs}`;
      // Wait until the file has stopped changing, so a half-written export is not imported.
      if (seen.get(name) !== mark || Date.now() - st.mtimeMs < SETTLE_MS || !st.size) { seen.set(name, mark); continue; }
      if (failed.get(name) === mark) continue;
      try {
        const handled = await handle?.(full, name);
        if (handled) {
          fs.rmSync(full, { force: true });
          seen.delete(name);
          console.log(`Inbox: ${handled}`);
          continue;
        }
        const id = await adoptFile(full, cleanName(name));
        seen.delete(name);
        const file = get('SELECT printable FROM files WHERE id = ?', id);
        if (file?.printable && getSetting('inbox_queue') !== '0') queueFile(id);
        console.log(`Inbox: added "${name}" to the library${file?.printable && getSetting('inbox_queue') !== '0' ? ' and the queue' : ''}`);
      } catch (e: any) {
        failed.set(name, mark);
        console.warn(`Inbox: could not import "${name}": ${e.message}`);
      }
    }
  } catch (e: any) {
    console.warn(`Inbox: ${e.message}`);
  } finally {
    scanning = false;
  }
}
export const fileCount = () => all('SELECT COUNT(*) n FROM files')[0].n;
