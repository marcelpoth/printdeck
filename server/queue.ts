import fs from 'node:fs';
import { all, get, run, tx, getSetting } from './db.ts';
import { printers, ACTIVE_STATES } from './bambu.ts';
import type { PrinterConn, PrinterState, Tray } from './bambu.ts';
import { colorDistance, jobPlate, spoolInSlot } from './jobs.ts';
import { notify } from './notify.ts';
import { canPrint, slotAt, slotIndex, slotName } from './models.ts';
import type { Choice, Choices } from './plates.ts';

const fail = (code: number, message: string) => Object.assign(new Error(message), { statusCode: code });
const traysOf = (s: PrinterState): Tray[] => [...s.ams.flatMap((a) => a.trays), ...(s.external ? [s.external] : [])];
const spoolLabel = (sp: any) => [sp.brand, sp.material, sp.color_name].filter(Boolean).join(' ');

// How far a loaded colour may be from the sliced one (sum of red, green and blue differences) and still count as the same.
const COLOUR_TOLERANCE = 96;

/** The spool in stock that fits a sliced filament: right material and colour, enough left; the most used one first. */
function spoolToFetch(f: any, printerId: number): string {
  const fits = all('SELECT s.*, p.name printer_name FROM spools s LEFT JOIN printers p ON p.id = s.printer_id WHERE s.archived = 0 AND upper(s.material) = upper(?) AND s.remaining_g >= ? ORDER BY s.remaining_g', f.type, f.used_g)
    .filter((sp) => colorDistance(sp.color_hex || '', f.color) <= COLOUR_TOLERANCE && sp.printer_id !== printerId);
  const sp = fits.find((x) => x.printer_id == null) ?? fits[0];
  if (!sp) return `No ${f.type} spool in this colour with ${Math.round(f.used_g)} g left is in stock`;
  const where = sp.printer_id != null ? `it is loaded in ${sp.printer_name}` : sp.location ? `stored in ${sp.location}` : 'no storage location saved';
  return `Load ${spoolLabel(sp)} (${Math.round(sp.remaining_g)} g left, ${where})`;
}

export interface Readiness {
  printer_id: number; printer_name: string;
  /** "model": the file was sliced for another kind of printer, so it can never start here. */
  status: 'ready' | 'busy' | 'offline' | 'filament' | 'model';
  issues: string[]; mapping: number[];
  /** How far the loaded colours are from the sliced ones, added up; lower is a closer match. */
  score: number;
  /** Which spool to fetch to fix a filament issue. */
  fetch: string[];
}

interface Pick { tray?: Tray; score?: number; issue?: string; fetch?: string; spool?: any }

/** Why a file cannot be printed on this printer because it was sliced for another model, or null. */
export function wrongModel(plate: any, printer: any): string | null {
  return canPrint(plate?.printer, printer.model) ? null : `The file was sliced for the ${plate.printer}, and ${printer.name} is a ${printer.model}. Slice it again for the ${printer.model}`;
}

/** Whether the tool behind a slot has another nozzle size than the file was sliced for. Only the H3C has a tool per slot. */
const wrongNozzle = (t: Tray, nozzle?: number) => !!t.nozzle && !!nozzle && t.nozzle !== nozzle;
const nozzleIssue = (t: Tray, nozzle?: number) => `The tool of ${slotName(t)} has a ${t.nozzle} mm nozzle, and the file was sliced for ${nozzle} mm`;

/** The loaded filament closest to what the file was sliced for. */
function matchingTray(f: any, all: Tray[], nozzle?: number): Pick {
  const same = all.filter((t) => t.type.toUpperCase() === String(f.type).toUpperCase());
  const trays = same.filter((t) => !wrongNozzle(t, nozzle));
  if (same.length && !trays.length) return { issue: nozzleIssue(same[0], nozzle), fetch: `Load ${f.type} in a slot whose tool has a ${nozzle} mm nozzle` };
  const tray = trays
    .sort((a, b) => colorDistance(a.color, f.color) - colorDistance(b.color, f.color))[0];
  if (!tray) return { issue: `No ${f.type} is loaded` };
  const score = colorDistance(tray.color, f.color);
  return { tray, score, issue: score > COLOUR_TOLERANCE ? `${f.type} is loaded, but not in the colour the file was sliced for` : undefined };
}

/** "PLA", "PLA Matte" and "PLA+" are all PLA. */
const baseMaterial = (m: string) => m.toUpperCase().split(/[^A-Z0-9]/)[0];

/** The slot holding the filament that was picked by hand, or why it cannot be used on this printer. */
function chosenTray(c: Choice, f: any, printerId: number, trays: Tray[]): Pick {
  if ('spool_id' in c) {
    const spool = get('SELECT s.*, p.name printer_name FROM spools s LEFT JOIN printers p ON p.id = s.printer_id WHERE s.id = ? AND s.archived = 0 AND s.created_at = ?', c.spool_id, c.since);
    if (!spool) return { issue: `The spool chosen for ${f.type} is no longer in stock`, fetch: 'Choose another filament for this print' };
    const label = spoolLabel(spool);
    if (spool.printer_id !== printerId) {
      const where = spool.printer_id != null ? `it is loaded in ${spool.printer_name}` : spool.location ? `stored in ${spool.location}` : 'no storage location saved';
      return { issue: `The chosen filament, ${label}, is not loaded`, fetch: `Load ${label} (${Math.round(spool.remaining_g)} g left, ${where}) and link it to its slot` };
    }
    const tray = trays.find((t) => t.ams_id === spool.ams_id && t.tray_id === spool.tray_id);
    if (!tray) return { issue: `The chosen filament, ${label}, is linked to a slot that is empty`, fetch: `Load ${label}` };
    if (baseMaterial(tray.type) !== baseMaterial(spool.material)) return { issue: `${slotName(tray)} holds ${tray.type}, not the chosen ${label}`, fetch: `Load ${label}, or link the right spool to that slot` };
    return { tray, spool };
  }
  if (c.printer_id !== printerId) return { issue: `The filament chosen for ${f.type} is in another printer`, fetch: 'Choose another filament or printer for this print' };
  const tray = trays.find((t) => slotIndex(t) === c.slot);
  if (!tray || tray.type.toUpperCase() !== c.type.toUpperCase() || colorDistance(tray.color, c.color) > COLOUR_TOLERANCE) {
    return { issue: `The ${c.type} chosen for this print is no longer in its slot`, fetch: 'Load it again, or choose another filament' };
  }
  return { tray, spool: { material: tray.type, color_hex: tray.color } };
}

/** Whether a queued job could start on a printer right now: printer free, right (or chosen) filament loaded, enough of it left. */
export function readinessOn(job: any, printer: any): Readiness {
  let s: PrinterState | null = null;
  try {
    s = printers.get(printer.id).state();
  } catch {
    // not connected
  }
  const issues: string[] = [];
  const fetch: string[] = [];
  const mapping: number[] = [];
  let score = 0;
  const plate = jobPlate(job);
  const model = wrongModel(plate, printer);
  if (s?.online && !model) {
    const trays = traysOf(s).filter((t) => t.type);
    const choices: Choices = JSON.parse(job.filament_choice || '{}');
    // What each slot has to deliver, since several of the print's filaments can come from the same spool.
    const needs = new Map<Tray, { grams: number; filament: any }>();
    for (const f of (plate?.filaments ?? []) as any[]) {
      const pick = choices[f.id] ? chosenTray(choices[f.id], f, printer.id, trays) : matchingTray(f, trays, plate.nozzle);
      if (pick.tray && wrongNozzle(pick.tray, plate.nozzle)) Object.assign(pick, { issue: nozzleIssue(pick.tray, plate.nozzle), fetch: `Move it to a slot whose tool has a ${plate.nozzle} mm nozzle` });
      mapping[f.id - 1] = pick.tray ? slotIndex(pick.tray) : -1;
      score += pick.score ?? 0;
      if (pick.issue) {
        issues.push(pick.issue);
        fetch.push(pick.fetch ?? spoolToFetch(f, printer.id));
      } else if (pick.tray) {
        // With a chosen filament, a replacement has to match that spool and not the file.
        const like = pick.spool ? { ...f, type: pick.spool.material, color: pick.spool.color_hex || '' } : f;
        needs.set(pick.tray, { grams: (needs.get(pick.tray)?.grams ?? 0) + f.used_g, filament: like });
      }
    }
    for (const [tray, need] of needs) {
      const spool = spoolInSlot(printer.id, tray.ams_id, tray.tray_id);
      if (!spool || spool.remaining_g >= need.grams) continue;
      issues.push(`Only ${Math.round(spool.remaining_g)} g left of ${spoolLabel(spool)} in ${slotName(tray)}; this print needs ${Math.round(need.grams)} g`);
      fetch.push(spoolToFetch({ ...need.filament, used_g: need.grams }, printer.id));
    }
  }
  if (model) issues.push(model);
  const busy = !!s && (ACTIVE_STATES.includes(s.gcode_state) || !!get("SELECT 1 FROM jobs WHERE printer_id = ? AND status IN ('starting', 'printing')", printer.id));
  return {
    printer_id: printer.id, printer_name: printer.name,
    status: model ? 'model' : !s?.online ? 'offline' : busy ? 'busy' : issues.length ? 'filament' : 'ready',
    issues, fetch, score, mapping: Array.from(mapping, (m) => m ?? -1),
  };
}

/** Readiness of a queued job on its chosen printer, or on every printer when none is chosen. */
export function readiness(job: any): Readiness[] {
  const rows = job.printer_id ? all('SELECT id, name, model FROM printers WHERE id = ?', job.printer_id) : all('SELECT id, name, model FROM printers WHERE enabled = 1 ORDER BY name');
  return rows.map((p) => readinessOn(job, p));
}

/** Uploads a queued job's file to a printer and starts it. */
export async function startJob(job: any, printerId: number, mapping: number[], options: any) {
  if (job.status !== 'queued') throw fail(400, 'This job is not in the queue');
  if (!printerId) throw fail(400, 'Choose a printer');
  const conn = printers.get(printerId);
  const s = conn.state();
  const plate = jobPlate(job);
  const model = wrongModel(plate, conn.row);
  if (model) throw fail(400, `${model}.`);
  for (const m of mapping) {
    const slot = slotAt(m);
    const tray = slot && traysOf(s).find((t) => t.ams_id === slot.ams_id && t.tray_id === slot.tray_id);
    if (tray && wrongNozzle(tray, plate?.nozzle)) throw fail(400, `${nozzleIssue(tray, plate.nozzle)}.`);
  }
  if (!s.online) throw fail(400, 'The printer is offline');
  if (ACTIVE_STATES.includes(s.gcode_state) || get("SELECT 1 FROM jobs WHERE printer_id = ? AND status IN ('starting', 'printing')", printerId)) throw fail(400, 'The printer is busy');
  const file = job.file_id ? get('SELECT * FROM files WHERE id = ?', job.file_id) : null;
  if (!file || !fs.existsSync(file.path)) throw fail(400, 'The file is missing from storage');
  try {
    await conn.startPrint(file.path, job.name, job.plate, mapping, options ?? {});
  } catch (e: any) {
    throw fail(502, 'Could not send the print to the printer: ' + e.message);
  }
  run("UPDATE jobs SET status = 'starting', printer_id = ?, ams_mapping = ?, options = ?, started_at = ?, start_at = NULL, schedule_note = NULL WHERE id = ?",
    printerId, JSON.stringify(mapping), JSON.stringify(options ?? {}), new Date().toISOString(), job.id);
}

// ---------- Scheduled starts ----------
const OFFLINE_GRACE_MS = 15 * 60_000;
const sending = new Set<number>();

/**
 * Starts queued jobs whose scheduled time has come. A job is only started when nothing suggests the build plate
 * could be occupied: the printer is free and no print has finished on it without the plate being marked clear.
 * Otherwise the schedule is dropped, with the reason saved on the job and sent as a notification.
 */
export async function runSchedule() {
  for (const job of all("SELECT * FROM jobs WHERE status = 'queued' AND start_at IS NOT NULL AND start_at <= ?", new Date().toISOString())) {
    if (sending.has(job.id)) continue;
    const hold = (why: string) => {
      run('UPDATE jobs SET start_at = NULL, schedule_note = ? WHERE id = ?', why, job.id);
      notify('failed', `Scheduled print not started: ${job.name}`, why);
    };
    const printer = job.printer_id ? get('SELECT id, name, model, plate_clear FROM printers WHERE id = ?', job.printer_id) : null;
    if (!printer) { hold('The printer it was scheduled on no longer exists.'); continue; }
    if (!printer.plate_clear) {
      hold(`A print finished on ${printer.name} and the build plate has not been marked clear.`);
      continue;
    }
    const r = readinessOn(job, printer);
    if (r.status === 'model') { hold(`${r.issues.join('. ')}.`); continue; }
    if (r.status === 'offline') {
      if (Date.now() - Date.parse(job.start_at) > OFFLINE_GRACE_MS) hold(`${printer.name} was offline at the scheduled time.`);
      continue;
    }
    if (r.status === 'busy') { hold(`${printer.name} was busy at the scheduled time.`); continue; }
    if (r.status === 'filament') { hold(`${r.issues.join('. ')}.`); continue; }
    sending.add(job.id);
    try {
      await startJob(job, printer.id, r.mapping, JSON.parse(job.options || '{}'));
    } catch (e: any) {
      hold(e.message);
    } finally {
      sending.delete(job.id);
    }
  }
}

// ---------- Spools with a Bambu RFID tag ----------
const BASIC_COLOURS: [string, string][] = [
  ['White', '#ffffff'], ['Black', '#000000'], ['Grey', '#808080'], ['Silver', '#c0c0c0'], ['Red', '#d32f2f'], ['Orange', '#f57c00'],
  ['Yellow', '#fdd835'], ['Green', '#2e9e44'], ['Blue', '#1e63d0'], ['Purple', '#7b3fb5'], ['Pink', '#f06292'], ['Brown', '#795548'], ['Beige', '#e6d5b8'],
];
const colourName = (hex: string) => [...BASIC_COLOURS].sort((a, b) => colorDistance(a[1], hex) - colorDistance(b[1], hex))[0][0];

const seenTags = new Map<number, string>();
/**
 * Bambu spools identify themselves through their RFID tag. When one is loaded, link the matching spool to that slot,
 * or add it to the inventory if it is new. Runs when the set of tagged spools in a printer changes.
 */
export function syncSpools(conn: PrinterConn) {
  if (!conn.online || getSetting('auto_spools') === '0') return;
  const id = conn.row.id;
  const tagged = traysOf(conn.state()).filter((t) => t.uuid && t.type);
  const key = tagged.map((t) => `${t.ams_id}:${t.tray_id}:${t.uuid}`).join();
  if (seenTags.get(id) === key) return;
  seenTags.set(id, key);
  tx(() => {
    for (const t of tagged) {
      const inSlot = spoolInSlot(id, t.ams_id, t.tray_id);
      let spool = get('SELECT * FROM spools WHERE rfid_uuid = ?', t.uuid);
      if (spool && inSlot?.id === spool.id) continue;
      if (!spool && inSlot && !inSlot.rfid_uuid && String(inSlot.material).toUpperCase() === t.type.toUpperCase()) {
        // A spool the user already linked to this slot by hand: remember its tag.
        run('UPDATE spools SET rfid_uuid = ? WHERE id = ?', t.uuid, inSlot.id);
        continue;
      }
      if (!spool) {
        const weight = t.weight > 0 ? t.weight : 1000;
        const color = t.color || '#888888';
        const like = get('SELECT * FROM spools WHERE material = ? AND COALESCE(name, \'\') = ? AND lower(color_hex) = lower(?) ORDER BY id DESC LIMIT 1', t.type, t.name, color);
        const r = run(
          `INSERT INTO spools (brand, material, name, color_name, color_hex, initial_g, remaining_g, price, low_g, buy_url, purchased_at, notes, rfid_uuid)
           VALUES ('Bambu Lab', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Added automatically from its RFID tag.', ?)`,
          t.type, t.name, like?.color_name || colourName(color), color, weight, t.remain >= 0 ? (weight * t.remain) / 100 : weight,
          like?.price ?? 0, like?.low_g ?? 150, like?.buy_url ?? null, new Date().toISOString().slice(0, 10), t.uuid,
        );
        spool = { id: Number(r.lastInsertRowid) };
      }
      run('UPDATE spools SET printer_id = NULL, ams_id = NULL, tray_id = NULL WHERE printer_id = ? AND ams_id = ? AND tray_id = ?', id, t.ams_id, t.tray_id);
      run('UPDATE spools SET printer_id = ?, ams_id = ?, tray_id = ?, archived = 0 WHERE id = ?', id, t.ams_id, t.tray_id, spool.id);
    }
  });
}
