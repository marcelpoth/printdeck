import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { DATA_DIR } from './db.ts';
import { parse3mf, parseSliceInfo } from './threemf.ts';
import type { Plate } from './threemf.ts';
import type { PrinterConn } from './bambu.ts';

const MAX_3MF_BYTES = 400 * 1024 * 1024;
const TMP_DIR = path.join(DATA_DIR, 'tmp');

export interface PrintInfo { plate: Plate; thumbnail: Buffer | null; file?: { path: string; name: string } }

async function toBuffer(ftp: any, remote: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await ftp.downloadTo(new Writable({ write: (c, _e, cb) => (chunks.push(c), cb()) }), remote);
  return Buffer.concat(chunks);
}

/**
 * Reads the slicer's data for the print that is running (filament per colour, time estimate, cover image)
 * from the printer's storage. Used for prints that were not started from PrintDeck.
 * Returns null when the printer does not expose the file, which is common for some ways of starting a print.
 */
export async function fetchPrintInfo(conn: PrinterConn): Promise<PrintInfo | null> {
  const r = conn.raw;
  const plateIdx = Number(r.plate_idx) || Number(/plate_(\d+)\.gcode/.exec(r.gcode_file || '')?.[1]) || 0;
  const pick = (plates: Plate[]) => plates.find((p) => p.index === plateIdx) ?? (plates.length === 1 || !plateIdx ? plates[0] : undefined);
  const names = new Set<string>();
  const file = String(r.gcode_file || '').replace(/^\/+/, '');
  if (/\.3mf$/i.test(file)) names.add(file);
  if (r.subtask_name) for (const ext of ['.gcode.3mf', '.3mf']) names.add(r.subtask_name + ext);

  const ftp = await conn.ftp();
  try {
    // 1. The sliced project file itself, in the places printers are known to keep it.
    for (const name of names) {
      for (const dir of ['/', '/cache/']) {
        const remote = dir + name;
        const size = await ftp.size(remote).catch(() => -1);
        if (size < 0 || size > MAX_3MF_BYTES) continue;
        fs.mkdirSync(TMP_DIR, { recursive: true });
        const tmp = path.join(TMP_DIR, `print-${conn.row.id}-${Date.now()}.3mf`);
        let keep = false;
        try {
          await ftp.downloadTo(tmp, remote);
          const info = await parse3mf(tmp, plateIdx || undefined);
          const plate = pick(info.plates);
          // The caller takes the file into the library, so the print can be queued again later.
          if (plate) return ((keep = true), { plate, thumbnail: info.thumbnail, file: { path: tmp, name: path.basename(name) } });
        } catch {
          // not there, still being written, or not a readable 3mf: try the next place
        } finally {
          if (!keep) fs.rmSync(tmp, { force: true });
        }
      }
    }
    // 2. P1 and A1 printers unpack the running job's metadata into a folder.
    for (const dir of ['/data/Metadata', '/Metadata']) {
      const xml = await toBuffer(ftp, `${dir}/slice_info.config`).catch(() => null);
      const plate = xml && pick(parseSliceInfo(xml.toString('utf8')));
      if (!plate) continue;
      const thumbnail = await toBuffer(ftp, `${dir}/plate_${plate.index}.png`).catch(() => null);
      return { plate, thumbnail };
    }
    return null;
  } finally {
    ftp.close();
  }
}
