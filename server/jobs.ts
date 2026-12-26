import { all, get, run, tx, getSetting } from './db.ts';
import { ACTIVE_STATES } from './bambu.ts';
import type { PrinterConn, PrinterState } from './bambu.ts';

const cancelRequested = new Set<number>();
export const requestCancel = (printerId: number) => cancelRequested.add(printerId);

const now = () => new Date().toISOString();
const START_TIMEOUT_MS = 5 * 60_000;

function snapshot(s: PrinterState) {
  const trays = [...s.ams.flatMap((a) => a.trays), ...(s.external ? [s.external] : [])];
  return JSON.stringify(trays.map((t) => ({ ams_id: t.ams_id, tray_id: t.tray_id, remain: t.remain })));
}

const spoolInSlot = (printerId: number, amsId: number, trayId: number) =>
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
  const energy = printer ? (printer.power_watts / 1000) * hours * Number(getSetting('kwh_price') || 0) : 0;
  const machine = printer ? printer.hourly_rate * hours : 0;
  run('UPDATE jobs SET filament_g = ?, filament_cost = ?, energy_cost = ?, machine_cost = ?, total_cost = ? WHERE id = ?', f.g, f.c, energy, machine, f.c + energy + machine, jobId);
}

function estimateUsage(job: any, s: PrinterState | null, fraction: number) {
  // 1. Started from the app: the slicer's per-filament estimate, mapped to the chosen AMS slots.
  if (job.file_id && job.ams_mapping) {
    const file = get('SELECT plates FROM files WHERE id = ?', job.file_id);
    const plate = (JSON.parse(file?.plates || '[]') as any[]).find((p) => p.index === job.plate);
    const mapping: number[] = JSON.parse(job.ams_mapping);
    if (plate?.filaments?.length) {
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
  const started = job.started_at ? Date.parse(job.started_at) : Date.now();
  const duration = Math.max(0, (Date.now() - started) / 1000);
  const fraction = status === 'done' ? 1 : Math.min(1, Math.max(0, (s?.percent ?? job.progress) / 100));
  run(
    'UPDATE jobs SET status = ?, finished_at = ?, duration_s = ?, progress = ?, notes = COALESCE(?, notes) WHERE id = ?',
    status, now(), duration, status === 'done' ? 100 : fraction * 100, note ?? null, job.id,
  );
  if (job.printer_id) run('UPDATE printers SET print_hours = print_hours + ? WHERE id = ?', duration / 3600, job.printer_id);
  const est = estimateUsage(job, s, fraction);
  setJobFilaments(job.id, est.usage, est.source);
}

/** Called on every printer status update: opens and closes history records as prints start and end. */
export function trackState(conn: PrinterConn) {
  if (!conn.online || !conn.raw.gcode_state) return;
  const s = conn.state();
  const id = conn.row.id;
  const active = ACTIVE_STATES.includes(s.gcode_state);
  const job = get("SELECT * FROM jobs WHERE printer_id = ? AND status IN ('starting', 'printing') ORDER BY id DESC LIMIT 1", id);
  if (active) {
    if (!job) {
      run(
        "INSERT INTO jobs (name, printer_id, status, source, started_at, ams_snapshot, progress) VALUES (?, ?, 'printing', 'external', ?, ?, ?)",
        s.job_name || 'Untitled print', id, now(), snapshot(s), s.percent,
      );
    } else if (job.status === 'starting') {
      cancelRequested.delete(id);
      run("UPDATE jobs SET status = 'printing', started_at = ?, ams_snapshot = ?, progress = 0 WHERE id = ?", now(), snapshot(s), job.id);
    } else if (Math.round(job.progress) !== Math.round(s.percent)) {
      run('UPDATE jobs SET progress = ? WHERE id = ?', s.percent, job.id);
    }
  } else if (job?.status === 'printing') {
    const cancelled = cancelRequested.delete(id) || s.gcode_state === 'IDLE';
    finalizeJob(job, s.gcode_state === 'FINISH' ? 'done' : cancelled ? 'cancelled' : 'failed', s);
  }
}

/** Jobs sent to a printer that never began printing are marked failed. */
export function expireStarting() {
  for (const job of all("SELECT * FROM jobs WHERE status = 'starting'")) {
    if (Date.now() - Date.parse(job.started_at) > START_TIMEOUT_MS) {
      run(
        "UPDATE jobs SET status = 'failed', finished_at = ?, notes = ? WHERE id = ?",
        now(), 'The printer did not start this print. Check that LAN mode and Developer Mode are enabled on the printer.', job.id,
      );
    }
  }
}
