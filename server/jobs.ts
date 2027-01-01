import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, tx, getSetting, THUMBS_DIR } from './db.ts';
import { ACTIVE_STATES } from './bambu.ts';
import type { PrinterConn, PrinterState, Tray } from './bambu.ts';
import { fetchPrintInfo } from './printinfo.ts';
import { notify } from './notify.ts';
import { adoptFile } from './library.ts';
import { syncBuild } from './builds.ts';
import { clearLink, syncOrder } from './flow.ts';
import { problemText, wasCancelled } from './errors.ts';
import type { Problem } from './errors.ts';

const cancelRequested = new Set<number>();
export const requestCancel = (printerId: number) => cancelRequested.add(printerId);

const now = () => new Date().toISOString();
/** Extra work when a print starts or ends (photos, energy readings), registered by other modules. */
export const jobHooks = { start: [] as ((job: any) => void)[], end: [] as ((job: any, status: string) => void)[] };
const fire = (list: ((...a: any[]) => void)[], ...a: any[]) => list.forEach((f) => { try { f(...a); } catch (e) { console.warn(e); } });
const START_TIMEOUT_MS = 5 * 60_000;

function snapshot(s: PrinterState) {
  const trays = [...s.ams.flatMap((a) => a.trays), ...(s.external ? [s.external] : [])];
  return JSON.stringify(trays.map((t) => ({ ams_id: t.ams_id, tray_id: t.tray_id, remain: t.remain })));
}

export const spoolInSlot = (printerId: number, amsId: number, trayId: number) =>
  get('SELECT * FROM spools WHERE printer_id = ? AND ams_id = ? AND tray_id = ? AND archived = 0', printerId, amsId, trayId);

/** Replaces a job's filament usage, adjusting spool stock for the difference, then recalculates costs. */
export function setJobFilaments(jobId: number, usage: { spool_id: number | null; grams: number; label?: string }[], source: string) {
  tx(() => {
    for (const old of all('SELECT * FROM job_filaments WHERE job_id = ?', jobId)) {
      if (old.spool_id) run('UPDATE spools SET remaining_g = remaining_g + ? WHERE id = ?', old.grams, old.spool_id);
    }
    run('DELETE FROM job_filaments WHERE job_id = ?', jobId);
    for (const u of usage) {
      const grams = Math.max(0, Number(u.grams) || 0);
      if (!grams) continue;
      const spool = u.spool_id ? get('SELECT * FROM spools WHERE id = ?', u.spool_id) : null;
      const cost = spool && spool.initial_g > 0 ? (grams * spool.price) / spool.initial_g : 0;
      const label = u.label || (spool ? [spool.brand, spool.material, spool.color_name].filter(Boolean).join(' ') : 'Unassigned');
      run('INSERT INTO job_filaments (job_id, spool_id, label, grams, cost) VALUES (?, ?, ?, ?, ?)', jobId, spool?.id ?? null, label, grams, cost);
      if (spool) run('UPDATE spools SET remaining_g = MAX(0, remaining_g - ?) WHERE id = ?', grams, spool.id);
    }
    run('UPDATE jobs SET usage_source = ? WHERE id = ?', source, jobId);
    recalcCosts(jobId);
  });
}

export function recalcCosts(jobId: number) {
  const job = get('SELECT * FROM jobs WHERE id = ?', jobId);
  if (!job) return;
  const printer = job.printer_id ? get('SELECT * FROM printers WHERE id = ?', job.printer_id) : null;
  const f = get('SELECT COALESCE(SUM(grams), 0) g, COALESCE(SUM(cost), 0) c FROM job_filaments WHERE job_id = ?', jobId);
  const hours = job.duration_s / 3600;
  // Measured by a smart plug when there is one, otherwise estimated from the printer's average power.
  const kwh = job.energy_kwh ?? (printer ? (printer.power_watts / 1000) * hours : 0);
  const energy = kwh * Number(getSetting('kwh_price') || 0);
  const machine = printer ? printer.hourly_rate * hours : 0;
  run('UPDATE jobs SET filament_g = ?, filament_cost = ?, energy_cost = ?, machine_cost = ?, total_cost = ? WHERE id = ?', f.g, f.c, energy, machine, f.c + energy + machine, jobId);
}

/** The slicer's data for the plate a job printed: from the library file, or fetched from the printer. */
export function jobPlate(job: any): any {
  if (job.plate_info) return JSON.parse(job.plate_info);
  if (!job.file_id) return null;
  const file = get('SELECT plates FROM files WHERE id = ?', job.file_id);
  return (JSON.parse(file?.plates || '[]') as any[]).find((p) => p.index === job.plate) ?? null;
}

export function colorDistance(a: string, b: string) {
  const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) || 0);
  const [x, y] = [rgb(a), rgb(b)];
  return Math.abs(x[0] - y[0]) + Math.abs(x[1] - y[1]) + Math.abs(x[2] - y[2]);
}
/** When the printer did not report which slot each filament came from: same material, closest colour. */
function guessMapping(filaments: any[], s: PrinterState): number[] {
  const trays: Tray[] = [...s.ams.flatMap((a) => a.trays), ...(s.external ? [s.external] : [])].filter((t) => t.type);
  const mapping: number[] = [];
  for (const f of filaments) {
    const same = trays.filter((t) => t.type.toUpperCase() === String(f.type).toUpperCase());
    const best = [...(same.length ? same : trays)].sort((a, b) => colorDistance(a.color, f.color) - colorDistance(b.color, f.color))[0];
    mapping[f.id - 1] = !best ? -1 : best.ams_id === 255 ? 254 : best.ams_id * 4 + best.tray_id;
  }
  return Array.from(mapping, (m) => m ?? -1);
}

// Problems reported while a print was running, per printer, so the reason survives if the printer clears it at the end.
const seenProblems = new Map<number, Problem[]>();

const fetching = new Set<number>();
/**
 * For a print started outside PrintDeck: reads the slicer's data from the printer in the background,
 * so the record gets a cover image and per-filament usage. Retries for a minute, since some printers
 * only expose the file a little while into the print.
 */
async function attachPrintInfo(jobId: number, conn: PrinterConn) {
  if (fetching.has(jobId)) return;
  fetching.add(jobId);
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 10_000));
    const job = get('SELECT status, plate_info FROM jobs WHERE id = ?', jobId);
    if (!job || job.status !== 'printing' || job.plate_info || !conn.online) return;
    try {
      const info = await fetchPrintInfo(conn);
      if (!info) continue;
      let thumb: string | null = null;
      if (info.thumbnail) {
        thumb = path.join(THUMBS_DIR, `job-${jobId}.png`);
        fs.writeFileSync(thumb, info.thumbnail);
      }
      // Keep the sliced file in the library, so this print can be queued again from PrintDeck.
      const fileId = info.file ? await adoptFile(info.file.path, info.file.name, { note: 'Kept from a print started outside PrintDeck', inUse: false }).catch(() => null) : null;
      const reported = Array.isArray(conn.raw.ams_mapping) ? JSON.stringify(conn.raw.ams_mapping.map(Number)) : null;
      run('UPDATE jobs SET plate_info = ?, thumb = ?, plate = ?, ams_mapping = COALESCE(ams_mapping, ?), file_id = COALESCE(file_id, ?) WHERE id = ?', JSON.stringify(info.plate), thumb, info.plate.index, reported, fileId, jobId);
      return;
    } catch (e: any) {
      if (attempt === 5) console.warn(`Could not read print data from "${conn.row.name}": ${e.message}`);
    }
  }
}

function estimateUsage(job: any, s: PrinterState | null, fraction: number) {
  // 1. Started from the app: the slicer's per-filament estimate, mapped to the chosen AMS slots.
  const plate = jobPlate(job);
  if (plate?.filaments?.length && (job.ams_mapping || s)) {
    const mapping: number[] = job.ams_mapping ? JSON.parse(job.ams_mapping) : guessMapping(plate.filaments, s!);
    {
      const usage = plate.filaments.map((f: any) => {
        const m = mapping[f.id - 1] ?? -1;
        const spool = m === 254 ? spoolInSlot(job.printer_id, 255, 254) : m >= 0 ? spoolInSlot(job.printer_id, Math.floor(m / 4), m % 4) : null;
        return { spool_id: spool?.id ?? null, grams: f.used_g * fraction, label: spool ? undefined : `${f.type} (no spool assigned)` };
      });
      return { usage, source: 'slicer' };
    }
  }
  // 2. Otherwise: change in the AMS "remaining %" reading, available for spools with a Bambu RFID tag.
  if (s && job.ams_snapshot) {
    const before: any[] = JSON.parse(job.ams_snapshot);
    const after: any[] = JSON.parse(snapshot(s));
    const usage: any[] = [];
    for (const b of before) {
      const a = after.find((t) => t.ams_id === b.ams_id && t.tray_id === b.tray_id);
      if (!a || b.remain < 0 || a.remain < 0 || a.remain >= b.remain) continue;
      const spool = spoolInSlot(job.printer_id, b.ams_id, b.tray_id);
      if (spool) usage.push({ spool_id: spool.id, grams: ((b.remain - a.remain) / 100) * spool.initial_g });
    }
    if (usage.length) return { usage, source: 'ams' };
  }
  return { usage: [], source: '' };
}

export function finalizeJob(job: any, status: string, s: PrinterState | null, note?: string) {
  // Why it ended early: what the printer reports now, else what it reported during the print.
  if (status !== 'done') {
    const problems = s?.problems.length ? s.problems : (seenProblems.get(job.printer_id) ?? []);
    const reason = problems.filter((p) => p.severe || status === 'failed').map(problemText).join(' · ');
    if (reason && !note) note = reason;
    run('UPDATE jobs SET fail_reason = ?, end_layer = ? WHERE id = ?', reason || null, s?.total_layers ? `${s.layer}/${s.total_layers}` : null, job.id);
  }
  seenProblems.delete(job.printer_id);
  const started = job.started_at ? Date.parse(job.started_at) : Date.now();
  const duration = Math.max(0, (Date.now() - started) / 1000);
  const fraction = status === 'done' ? 1 : Math.min(1, Math.max(0, (s?.percent ?? job.progress) / 100));
  run(
    'UPDATE jobs SET status = ?, finished_at = ?, duration_s = ?, progress = ?, reviewed = 0 WHERE id = ?',
    status, now(), duration, status === 'done' ? 100 : fraction * 100, job.id,
  );
  // Whatever was printed is still on the plate until someone says it has been removed.
  if (job.printer_id) run('UPDATE printers SET print_hours = print_hours + ?, plate_clear = 0 WHERE id = ?', duration / 3600, job.printer_id);
  const est = estimateUsage(job, s, fraction);
  const before = all('SELECT id, remaining_g FROM spools WHERE archived = 0');
  setJobFilaments(job.id, est.usage, est.source);

  const printer = job.printer_id ? get('SELECT name FROM printers WHERE id = ?', job.printer_id)?.name : null;
  const where = printer ? ` on ${printer}` : '';
  const mins = Math.round(duration / 60);
  const took = mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
  syncBuild(job.build_id);
  syncOrder(job.order_id);
  // The notification links to the page where the plate is marked clear, which can start the next job.
  const url = job.printer_id ? clearLink(job.printer_id) : undefined;
  const next = url ? get("SELECT name FROM jobs WHERE status = 'queued' AND start_at IS NULL AND (printer_id IS NULL OR printer_id = ?) ORDER BY position, id LIMIT 1", job.printer_id)?.name : null;
  const link = url ? { label: 'Plate is clear', url } : undefined;
  const after = next ? ` Next in the queue: "${next}".` : '';
  if (status === 'done') notify('done', `Print finished: ${job.name}`, `"${job.name}" finished${where} after ${took}.${after}`, link);
  else notify('failed', `Print ${status}: ${job.name}`, `"${job.name}" ${status === 'failed' ? 'failed' : 'was stopped'}${where} at ${Math.round(fraction * 100)}% after ${took}.${note ? ' ' + note : ''}${after}`, link);
  for (const b of before) {
    const sp = get('SELECT * FROM spools WHERE id = ?', b.id);
    if (sp && b.remaining_g > sp.low_g && sp.remaining_g <= sp.low_g) {
      const label = [sp.brand, sp.material, sp.name, sp.color_name].filter(Boolean).join(' ');
      notify('low', `Filament running low: ${label}`, `${label} has ${Math.round(sp.remaining_g)} g left.`);
    }
  }
  fire(jobHooks.end, job, status);
}

/** Called on every printer status update: opens and closes history records as prints start and end. */
export function trackState(conn: PrinterConn) {
  if (!conn.online || !conn.raw.gcode_state) return;
  const s = conn.state();
  const id = conn.row.id;
  const active = ACTIVE_STATES.includes(s.gcode_state);
  const job = get("SELECT * FROM jobs WHERE printer_id = ? AND status IN ('starting', 'printing') ORDER BY id DESC LIMIT 1", id);
  if (active) {
    if (s.problems.some((p) => p.severe)) seenProblems.set(id, s.problems);
    if (!job) {
      const r = run(
        "INSERT INTO jobs (name, printer_id, status, source, started_at, ams_snapshot, progress) VALUES (?, ?, 'printing', 'external', ?, ?, ?)",
        s.job_name || 'Untitled print', id, now(), snapshot(s), s.percent,
      );
      attachPrintInfo(Number(r.lastInsertRowid), conn);
      fire(jobHooks.start, { id: Number(r.lastInsertRowid), printer_id: id });
    } else if (job.status === 'starting') {
      cancelRequested.delete(id);
      run("UPDATE jobs SET status = 'printing', started_at = ?, ams_snapshot = ?, progress = 0 WHERE id = ?", now(), snapshot(s), job.id);
      syncOrder(job.order_id);
      fire(jobHooks.start, job);
    } else {
      if (Math.round(job.progress) !== Math.round(s.percent)) run('UPDATE jobs SET progress = ? WHERE id = ?', s.percent, job.id);
      // After a restart of the app mid-print, try again to read the print's data.
      if (job.source === 'external' && !job.plate_info) attachPrintInfo(job.id, conn);
    }
  } else if (job?.status === 'printing') {
    const cancelled = cancelRequested.delete(id) || s.gcode_state === 'IDLE' || wasCancelled(conn.raw);
    finalizeJob(job, s.gcode_state === 'FINISH' ? 'done' : cancelled ? 'cancelled' : 'failed', s);
    delete conn.raw.ams_mapping; // belongs to the print that just ended
  }
}

/** Jobs sent to a printer that never began printing are marked failed. */
export function expireStarting() {
  for (const job of all("SELECT * FROM jobs WHERE status = 'starting'")) {
    if (Date.now() - Date.parse(job.started_at) > START_TIMEOUT_MS) {
      run(
        "UPDATE jobs SET status = 'failed', finished_at = ?, fail_reason = ? WHERE id = ?",
        now(), 'The printer did not start this print. Check that LAN mode and Developer Mode are enabled on the printer.', job.id,
      );
    }
  }
}
