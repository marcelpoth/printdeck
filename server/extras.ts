import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import mqtt from 'mqtt';
import type { MqttClient } from 'mqtt';
import { all, get, run, db, getSetting, DATA_DIR, FILES_DIR } from './db.ts';
import { printers, ACTIVE_STATES } from './bambu.ts';
import { cameraFrame } from './camera.ts';
import { notify } from './notify.ts';
import { jobHooks, recalcCosts } from './jobs.ts';
import { planStarts } from './flow.ts';
import { startJob } from './queue.ts';
import { mergeFilaments, platesOf } from './plates.ts';

export const SNAP_DIR = path.join(DATA_DIR, 'snapshots');
export const LAPSE_DIR = path.join(DATA_DIR, 'timelapse');
export const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups'));
for (const d of [SNAP_DIR, LAPSE_DIR]) fs.mkdirSync(d, { recursive: true });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const printingJob = (printerId: number) => get("SELECT * FROM jobs WHERE printer_id = ? AND status = 'printing' ORDER BY id DESC LIMIT 1", printerId);

function ffmpeg(args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-loglevel', 'error', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => (err = (err + d).slice(-300)));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(err.trim() || `ffmpeg exited with ${code}`))));
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}

// ---------- Timelapse, final photo and failure watch ----------
const SAMPLE_MS = 20_000;
const STILL_MS = 15 * 60_000;
export interface Capture {
  frames: number; lastFrame: Buffer | null; lastSample: number;
  sig: Uint8Array | null; base: Float32Array | null; history: number[]; strikes: number; stillSince: number; warned: boolean;
}
const captures = new Map<number, Capture>(); // job id -> state
const meanDiff = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
};
const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? 0;

/**
 * A simple check on the camera picture, not a trained detector: it warns when the picture changes a lot within
 * a minute compared with how it has been changing, or when it stops changing at all while the printer says it prints.
 */
export function watch(c: Capture, sig: Uint8Array, running: boolean): string | null {
  const prev = c.sig;
  c.sig = sig;
  if (!prev || !c.base) {
    c.base = Float32Array.from(sig);
    return null;
  }
  if (meanDiff(sig, prev) < 0.4 && running) {
    c.stillSince ||= Date.now();
    if (Date.now() - c.stillSince > STILL_MS) return 'The camera picture has not changed for 15 minutes while the printer reports that it is printing.';
  } else c.stillSince = 0;
  const jump = meanDiff(sig, c.base);
  for (let i = 0; i < sig.length; i++) c.base[i] = c.base[i] * 0.9 + sig[i] * 0.1;
  if (c.history.length >= 15 && jump > Math.max(18, 4 * median(c.history))) c.strikes++;
  else {
    c.strikes = 0;
    c.history.push(jump);
    if (c.history.length > 60) c.history.shift();
  }
  return c.strikes >= 3 ? 'The camera picture changed a lot within a minute. Have a look at the print.' : null;
}

async function sampleCameras() {
  for (const conn of printers.conns.values()) {
    const row = conn.row;
    if ((!row.timelapse && !row.watch) || row.camera === 'off' || !conn.online) continue;
    const job = printingJob(row.id);
    if (!job) continue;
    const frame = cameraFrame(row); // also keeps the camera connected during the print
    if (!frame) continue;
    let c = captures.get(job.id);
    if (!c) captures.set(job.id, (c = { frames: 0, lastFrame: null, lastSample: 0, sig: null, base: null, history: [], strikes: 0, stillSince: 0, warned: false }));
    if (Date.now() - c.lastSample < SAMPLE_MS || frame === c.lastFrame) continue;
    c.lastSample = Date.now();
    c.lastFrame = frame;
    if (row.timelapse) {
      const dir = path.join(LAPSE_DIR, String(job.id));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, String(++c.frames).padStart(5, '0') + '.jpg'), frame);
    }
    if (row.watch && !c.warned) {
      try {
        const sig = new Uint8Array(await ffmpeg(['-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-vf', 'scale=32:18,format=gray', '-frames:v', '1', '-f', 'rawvideo', 'pipe:1'], frame));
        const warning = sig.length === 576 ? watch(c, sig, conn.state().gcode_state === 'RUNNING') : null;
        if (warning) {
          c.warned = true;
          run('UPDATE jobs SET watch_note = ? WHERE id = ?', warning, job.id);
          notify('failed', `Check the print: ${job.name}`, `${warning} (${row.name})`);
        }
      } catch {
        // a frame that cannot be read is skipped
      }
    }
  }
}

/** Sends the final photo as a second push message. Only ntfy can take a picture directly. */
async function pushPhoto(title: string, jpeg: Buffer) {
  const url = getSetting('notify_ntfy_url');
  if (!url || getSetting('notify_done') === '0') return;
  await fetch(url, { method: 'PUT', body: new Uint8Array(jpeg), headers: { Title: title.replace(/[^\x20-\x7e]/g, '?'), Filename: 'print.jpg' }, signal: AbortSignal.timeout(15_000) }).catch(() => {});
}

async function finishCapture(job: any, status: string) {
  const row = get('SELECT * FROM printers WHERE id = ?', job.printer_id);
  const c = captures.get(job.id);
  captures.delete(job.id);
  if (!row || row.camera === 'off') return;
  let frame = c?.lastFrame ?? null;
  for (let i = 0; i < 6; i++) {
    const f = cameraFrame(row);
    if (f) { frame = f; break; }
    await sleep(2000);
  }
  if (frame) {
    const file = path.join(SNAP_DIR, `job-${job.id}.jpg`);
    fs.writeFileSync(file, frame);
    run('UPDATE jobs SET snapshot = ? WHERE id = ?', file, job.id);
    if (status === 'done') pushPhoto(`Photo: ${job.name}`, frame);
  }
  const dir = path.join(LAPSE_DIR, String(job.id));
  if (fs.existsSync(dir)) {
    const out = path.join(LAPSE_DIR, `job-${job.id}.mp4`);
    try {
      if ((c?.frames ?? fs.readdirSync(dir).length) >= 10) {
        await ffmpeg(['-y', '-framerate', '30', '-i', path.join(dir, '%05d.jpg'), '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out]);
        run('UPDATE jobs SET timelapse = ? WHERE id = ?', out, job.id);
      }
    } catch (e: any) {
      console.warn(`Timelapse for job ${job.id} failed: ${e.message}`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- Energy from a smart plug ----------
export const PLUG_TYPES = ['shelly', 'shelly1', 'tasmota'];
const PLUG_HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i;
export const validPlugHost = (h: string) => PLUG_HOST.test(h);

/** The plug's running energy total in kWh. */
export async function plugEnergy(row: { plug_type?: string; plug_host?: string }): Promise<number | null> {
  if (!row.plug_type || !row.plug_host || !validPlugHost(row.plug_host)) return null;
  const read = async (p: string) => {
    const res = await fetch(`http://${row.plug_host}${p}`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`The plug answered with status ${res.status}`);
    return res.json() as any;
  };
  let kwh: number;
  if (row.plug_type === 'shelly') kwh = Number((await read('/rpc/Switch.GetStatus?id=0'))?.aenergy?.total) / 1000; // Wh
  else if (row.plug_type === 'shelly1') kwh = Number((await read('/meter/0'))?.total) / 60_000; // watt-minutes
  else kwh = Number((await read('/cm?cmnd=EnergyTotal'))?.EnergyTotal?.Total);
  if (!Number.isFinite(kwh)) throw new Error('The plug did not report an energy total');
  return kwh;
}

async function energyAtStart(job: any) {
  const row = get('SELECT plug_type, plug_host FROM printers WHERE id = ?', job.printer_id);
  if (!row?.plug_type) return;
  const kwh = await plugEnergy(row).catch(() => null);
  if (kwh !== null) run('UPDATE jobs SET energy_start = ? WHERE id = ?', kwh, job.id);
}
async function energyAtEnd(job: any) {
  const start = get('SELECT energy_start FROM jobs WHERE id = ?', job.id)?.energy_start;
  const row = get('SELECT plug_type, plug_host FROM printers WHERE id = ?', job.printer_id);
  if (start == null || !row?.plug_type) return;
  const kwh = await plugEnergy(row).catch(() => null);
  if (kwh === null || kwh < start) return; // unreachable, or the plug's counter was reset
  run('UPDATE jobs SET energy_kwh = ? WHERE id = ?', kwh - start, job.id);
  recalcCosts(job.id);
}

jobHooks.start.push((job) => { energyAtStart(job).catch(() => {}); });
jobHooks.end.push((job, status) => {
  energyAtEnd(job).catch(() => {});
  finishCapture(job, status).catch((e) => console.warn(`Photo for job ${job.id} failed: ${e.message}`));
});

// ---------- Start the next job by itself ----------
const dispatching = new Set<number>();
/** With "start by itself" on: free printers whose plate was marked clear take the jobs they can print, best filament match first. */
async function dispatch() {
  if (getSetting('auto_dispatch') !== '1') return;
  const free = all('SELECT * FROM printers WHERE enabled = 1 AND plate_clear = 1').filter((p) => !dispatching.has(p.id));
  for (const { job, printer: p, mapping } of planStarts(free)) {
    dispatching.add(p.id);
    try {
      await startJob(job, p.id, mapping, JSON.parse(job.options || 'null') ?? { bed_levelling: 1 });
      console.log(`Started "${job.name}" on ${p.name} by itself`);
    } catch (e: any) {
      console.warn(`Could not start "${job.name}" on ${p.name}: ${e.message}`);
    } finally {
      setTimeout(() => dispatching.delete(p.id), 60_000);
    }
  }
}

// ---------- Drying ----------
export function dryLimits(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of String(getSetting('dry_limits') ?? '').split(',')) {
    const [m, d] = part.split(':').map((x) => x.trim());
    if (m && Number(d) > 0) out[m.toUpperCase()] = Number(d);
  }
  return out;
}
/** Spools that have been out longer than their material tolerates since they were last dried (or bought). */
export function spoolsToDry() {
  const limits = dryLimits();
  return all('SELECT * FROM spools WHERE archived = 0 AND remaining_g > 0')
    .map((s) => {
      const limit = limits[String(s.material).toUpperCase()] ?? limits[String(s.material).toUpperCase().split(/[ -]/)[0]];
      const since = Date.parse(s.dried_at || s.purchased_at || s.created_at + 'Z') || Date.parse(s.created_at);
      const days = Math.floor((Date.now() - since) / 86400_000);
      return { ...s, dry_limit: limit ?? null, dry_days: days, dry_due: !!limit && days >= limit };
    });
}

// ---------- Quotes ----------
/** Price for printing a sliced file: filament, electricity, machine time and labour, plus the markup. */
export function quote(b: any) {
  const file = get('SELECT * FROM files WHERE id = ?', b.file_id);
  if (!file?.printable) throw Object.assign(new Error('Choose a sliced file'), { statusCode: 400 });
  // One plate, or all of them: a file with several plates makes one product.
  const plates = platesOf(file).filter((p) => !Number(b.plate) || p.index === Number(b.plate));
  if (!plates.length) throw Object.assign(new Error('The file has no plate data'), { statusCode: 400 });
  const copies = Math.max(1, Math.round(Number(b.copies) || 1));
  const printer = get('SELECT * FROM printers WHERE id = ?', b.printer_id) ?? get('SELECT * FROM printers WHERE enabled = 1 ORDER BY id LIMIT 1');
  const perGram = (type: string) =>
    get('SELECT SUM(price) / SUM(initial_g) v FROM spools WHERE price > 0 AND initial_g > 0 AND upper(material) = upper(?)', type)?.v ??
    get('SELECT SUM(price) / SUM(initial_g) v FROM spools WHERE price > 0 AND initial_g > 0')?.v ?? 0;
  const filaments = mergeFilaments(plates).map((f) => ({ type: f.type, color: f.color, grams: f.used_g, cost: f.used_g * perGram(f.type) }));
  const hours = plates.reduce((a, p) => a + p.prediction_s, 0) / 3600;
  const each = {
    filament: filaments.reduce((a, f) => a + f.cost, 0),
    energy: printer ? (printer.power_watts / 1000) * hours * Number(getSetting('kwh_price') || 0) : 0,
    machine: printer ? printer.hourly_rate * hours : 0,
  };
  const labour = (Math.max(0, Number(b.labour_min) || 0) / 60) * Number(getSetting('labour_rate') || 0);
  const markup = b.markup_pct === undefined || b.markup_pct === '' ? Number(getSetting('markup_pct') || 0) : Number(b.markup_pct);
  const cost = (each.filament + each.energy + each.machine) * copies + labour;
  const price = cost * (1 + markup / 100);
  return {
    file_id: file.id, name: file.name.replace(/(\.gcode)?\.3mf$/i, ''), plate: Number(b.plate) || null, copies, printer_name: printer?.name ?? null,
    hours: hours * copies, grams: filaments.reduce((a, f) => a + f.grams, 0) * copies, filaments,
    filament: each.filament * copies, energy: each.energy * copies, machine: each.machine * copies, labour, cost, markup_pct: markup,
    price, unit_price: price / copies,
  };
}

// ---------- Automatic backups ----------
const stamp = () => new Date().toISOString().slice(0, 10);
export function listBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR).filter((n) => /^printdeck-\d{4}-\d\d-\d\d\.db$/.test(n)).sort().reverse()
    .map((name) => ({ name, size: fs.statSync(path.join(BACKUP_DIR, name)).size }));
}
export function runBackup() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const target = path.join(BACKUP_DIR, `printdeck-${stamp()}.db`);
  fs.rmSync(target, { force: true });
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  if (getSetting('backup_files') === '1') fs.cpSync(FILES_DIR, path.join(BACKUP_DIR, 'files'), { recursive: true, force: false, errorOnExist: false });
  const keep = Math.max(1, Number(getSetting('backup_keep')) || 7);
  for (const old of listBackups().slice(keep)) fs.rmSync(path.join(BACKUP_DIR, old.name), { force: true });
  return { name: path.basename(target), dir: BACKUP_DIR };
}
function nightlyBackup() {
  if (getSetting('backup_auto') === '0' || listBackups().some((b) => b.name.includes(stamp()))) return;
  try {
    runBackup();
  } catch (e: any) {
    console.warn(`Automatic backup failed: ${e.message}`);
  }
}

// ---------- Home Assistant (MQTT discovery) ----------
let ha: MqttClient | null = null;
let haKey = '';
export let haStatus = 'off';
const haSent = new Map<number, string>();
const HA_SENSORS: [string, string, string | null, string | null][] = [
  ['status', 'Status', null, null], ['job', 'Job', null, null], ['progress', 'Progress', '%', null], ['remaining', 'Time left', 'min', 'duration'],
  ['nozzle', 'Nozzle', '°C', 'temperature'], ['bed', 'Bed', '°C', 'temperature'], ['layer', 'Layer', null, null],
];
function haDiscovery() {
  if (!ha) return;
  for (const p of all('SELECT id, name, model FROM printers')) {
    const device = { identifiers: [`printdeck_${p.id}`], name: p.name, manufacturer: 'Bambu Lab', model: p.model, via_device: 'printdeck' };
    for (const [key, label, unit, cls] of HA_SENSORS)
      ha.publish(`homeassistant/sensor/printdeck_${p.id}_${key}/config`, JSON.stringify({
        name: label, unique_id: `printdeck_${p.id}_${key}`, state_topic: `printdeck/printer/${p.id}`, value_template: `{{ value_json.${key} }}`,
        availability_topic: 'printdeck/status', device, ...(unit ? { unit_of_measurement: unit } : {}), ...(cls ? { device_class: cls } : {}),
      }), { retain: true });
  }
  ha.publish('homeassistant/sensor/printdeck_queue/config', JSON.stringify({
    name: 'Print queue', unique_id: 'printdeck_queue', state_topic: 'printdeck/queue', availability_topic: 'printdeck/status',
    device: { identifiers: ['printdeck'], name: 'PrintDeck' },
  }), { retain: true });
}
function haPublish() {
  if (!ha?.connected) return;
  for (const s of printers.states()) {
    const active = ACTIVE_STATES.includes(s.gcode_state);
    const body = JSON.stringify({
      status: !s.online ? 'offline' : { RUNNING: 'printing', PREPARE: 'preparing', SLICING: 'preparing', PAUSE: 'paused', FINISH: 'finished', FAILED: 'stopped' }[s.gcode_state] ?? 'idle',
      job: active ? s.job_name : '', progress: active ? s.percent : 0, remaining: active ? s.remaining_min : 0,
      nozzle: Math.round(s.nozzle), bed: Math.round(s.bed), layer: active ? `${s.layer}/${s.total_layers}` : '',
    });
    if (haSent.get(s.id) === body) continue;
    haSent.set(s.id, body);
    ha.publish(`printdeck/printer/${s.id}`, body, { retain: true });
  }
  ha.publish('printdeck/queue', String(get("SELECT COUNT(*) n FROM jobs WHERE status = 'queued'").n), { retain: true });
}
/** Connects to (or disconnects from) the MQTT broker Home Assistant listens to, after the settings change. */
export function haSync() {
  const url = (getSetting('ha_mqtt_url') || '').trim();
  const user = getSetting('ha_mqtt_user') || '';
  const pass = getSetting('secret_ha_mqtt_pass') || '';
  const key = [url, user, pass].join('\n');
  if (key === haKey) return;
  haKey = key;
  ha?.end(true);
  ha = null;
  haSent.clear();
  haStatus = 'off';
  if (!url) return;
  haStatus = 'connecting';
  ha = mqtt.connect(url, {
    username: user || undefined, password: pass || undefined, reconnectPeriod: 15_000, connectTimeout: 10_000,
    will: { topic: 'printdeck/status', payload: 'offline', retain: true, qos: 0 },
  });
  ha.on('connect', () => {
    haStatus = 'connected';
    ha!.publish('printdeck/status', 'online', { retain: true });
    haDiscovery();
    haPublish();
  });
  ha.on('error', (e) => (haStatus = `error: ${e.message}`));
  ha.on('close', () => haStatus !== 'off' && !haStatus.startsWith('error') && (haStatus = 'disconnected'));
}

export function startExtras() {
  setInterval(() => sampleCameras().catch(() => {}), 5000);
  setInterval(() => dispatch().catch(() => {}), 20_000);
  setInterval(haPublish, 5000);
  setInterval(haDiscovery, 10 * 60_000);
  setInterval(nightlyBackup, 30 * 60_000);
  setTimeout(nightlyBackup, 60_000);
  haSync();
}
