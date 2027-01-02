import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { all, get, run, getSetting, DATA_DIR, FILES_DIR, THUMBS_DIR } from './db.ts';
import { parse3mf } from './threemf.ts';
import { dropIfEmpty, makeCurrent, makeVersion, projectFor, rootOf, sameFile, versionsOf } from './projects.ts';
import { cleanChoices, platesOf, printName } from './plates.ts';

export const kindOf = (name: string) => {
  const n = name.toLowerCase();
  if (n.endsWith('.3mf')) return '3mf';
  if (n.endsWith('.gcode') || n.endsWith('.bgcode')) return 'gcode';
  return ['stl', 'step', 'stp', 'obj', 'scad', 'f3d'].find((e) => n.endsWith('.' + e)) ?? 'other';
};
export const cleanName = (name: string) => path.basename(name || 'file').replace(/[\x00-\x1f\\/]/g, '_');
/** A new, unique place in the library's storage for a file with this name. */
export const storagePath = (name: string) => path.join(FILES_DIR, `${Date.now()}-${randomBytes(4).toString('hex')}${path.extname(name).toLowerCase()}`);

/** Registers a file that is already in the library's storage: reads its slicer data and cover image. Without a project, it goes where its name fits. */
export async function addFile(stored: string, name: string, projectId: number | null = null): Promise<number> {
  const kind = kindOf(name);
  let info = { plates: [] as any[], printable: false, thumbnail: null as Buffer | null };
  if (kind === '3mf') info = await parse3mf(stored).catch(() => info);
  const id = Number(
    run('INSERT INTO files (name, kind, size, path, printable, plates, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)', name, kind, fs.statSync(stored).size, stored, info.printable, JSON.stringify(info.plates), projectId ?? projectFor(name)).lastInsertRowid,
  );
  if (info.thumbnail) {
    const thumb = path.join(THUMBS_DIR, `${id}.png`);
    fs.writeFileSync(thumb, info.thumbnail);
    run('UPDATE files SET thumb = ? WHERE id = ?', thumb, id);
  }
  return id;
}

const identical = (a: string, b: string) => fs.existsSync(a) && fs.statSync(a).size === fs.statSync(b).size && fs.readFileSync(a).equals(fs.readFileSync(b));

/**
 * Adds a file that is already in the library's storage. One that is there already is not stored twice, and one with
 * the name of an earlier file becomes its next version. `inUse` false keeps the earlier version as the one in use.
 */
export async function placeFile(stored: string, name: string, { projectId = null, note = null, inUse = true }: { projectId?: number | null; note?: string | null; inUse?: boolean } = {}): Promise<{ id: number; version: number; known: boolean }> {
  const twin = all('SELECT * FROM files WHERE name = ? AND size = ? ORDER BY id DESC', name, fs.statSync(stored).size).find((f) => (!projectId || f.project_id === projectId) && identical(f.path, stored));
  if (twin) {
    fs.rmSync(stored, { force: true });
    return { id: twin.id, version: twin.version, known: true };
  }
  const kind = kindOf(name);
  const printable = kind === '3mf' && (await parse3mf(stored).catch(() => null))?.printable === true;
  const old = sameFile({ name, kind, printable }, projectId);
  const id = await addFile(stored, name, old?.project_id ?? projectId);
  return { id, version: old ? makeVersion(id, old, note, inUse) : 1, known: false };
}

/** Moves a file from elsewhere into the library. */
export async function adoptFile(source: string, name: string, options: { note?: string; inUse?: boolean } = {}): Promise<number> {
  const stored = storagePath(name);
  try {
    fs.renameSync(source, stored);
  } catch {
    fs.copyFileSync(source, stored); // another disk or share
    fs.rmSync(source, { force: true });
  }
  return (await placeFile(stored, name, options)).id;
}

/** Files added before PrintDeck looked at which printer they were sliced for: reads that from them once. */
export async function readSlicedFor() {
  for (const f of all('SELECT id, path, plates FROM files WHERE printable = 1')) {
    const plates = platesOf(f);
    if (plates.every((p) => p.printer !== undefined)) continue;
    const info = await parse3mf(f.path).catch(() => null);
    if (!info) continue;
    for (const p of plates) {
      const read = info.plates.find((x) => x.index === p.index);
      Object.assign(p, { printer: read?.printer ?? '', nozzle: read?.nozzle });
    }
    run('UPDATE files SET plates = ? WHERE id = ?', JSON.stringify(plates), f.id);
  }
}

/** Deletes one version of a file. If it was the one in use, the newest that is left takes over. */
export function deleteFile(f: any) {
  run('DELETE FROM files WHERE id = ?', f.id);
  const [next] = versionsOf(rootOf(f));
  if (!next) run('DELETE FROM set_items WHERE file_root = ?', rootOf(f));
  else if (f.is_current) makeCurrent(next);
  fs.rmSync(f.path, { force: true });
  if (f.thumb) fs.rmSync(f.thumb, { force: true });
  dropPlateImages(f);
  dropIfEmpty(f.project_id);
}

const plateThumb = (fileId: number, plate: number) => path.join(THUMBS_DIR, `${fileId}-plate-${plate}.png`);
/** The slicer's picture of one plate, read from the file the first time it is needed. Null when there is none. */
export async function plateImage(file: any, plate: number): Promise<string | null> {
  if (!platesOf(file).some((p) => p.index === plate)) return null;
  const image = plateThumb(file.id, plate);
  if (fs.existsSync(image)) return image;
  if (!fs.existsSync(file.path)) return null;
  const { thumbnail } = await parse3mf(file.path, plate);
  if (!thumbnail) return null;
  fs.writeFileSync(image, thumbnail);
  return image;
}
/** Removes the plate pictures of a deleted file, whose number may be used again. */
export const dropPlateImages = (file: any) => platesOf(file).forEach((p) => fs.rmSync(plateThumb(file.id, p.index), { force: true }));

export interface QueueExtra { name?: string; printer_id?: number | null; order_id?: number | null; notes?: string | null; plate?: number | null; filament_choice?: any; build_id?: number | null; build_item?: number | null }

/** Adds one plate of a sliced file to the end of the queue: the given one, or the first. */
export function queueFile(fileId: number, extra: QueueExtra = {}): number {
  const file = get('SELECT * FROM files WHERE id = ?', fileId);
  const plates = platesOf(file);
  const plate = extra.plate || plates[0]?.index || 1;
  const pos = get("SELECT COALESCE(MAX(position), 0) + 1 p FROM jobs WHERE status = 'queued'").p;
  // The start options that worked last time for this file are used again. The printer is left open so
  // that whichever suitable printer is free can take it.
  const last = get("SELECT options FROM jobs WHERE file_id = ? AND status = 'done' ORDER BY plate = ? DESC, finished_at DESC LIMIT 1", fileId, plate);
  const choice = cleanChoices(extra.filament_choice, plates.find((p) => p.index === plate)?.filaments ?? []);
  return Number(
    run('INSERT INTO jobs (name, file_id, printer_id, order_id, plate, position, options, notes, filament_choice, build_id, build_item) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      printName(file, plate, extra.name), fileId, extra.printer_id || null, extra.order_id || null, plate, pos, last?.options ?? null, extra.notes || null, choice, extra.build_id ?? null, extra.build_item ?? null).lastInsertRowid,
  );
}

/** Adds every plate of a sliced file to the queue: together they make one copy. */
export function queueAllPlates(fileId: number, extra: QueueExtra = {}): number[] {
  const plates = platesOf(get('SELECT plates FROM files WHERE id = ?', fileId));
  return (plates.length ? plates.map((p) => p.index) : [1]).map((plate) => queueFile(fileId, { ...extra, plate }));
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
        if (file?.printable && getSetting('inbox_queue') !== '0') queueAllPlates(id);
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
