import mqtt from 'mqtt';
import type { MqttClient } from 'mqtt';
import { Client as FtpClient } from 'basic-ftp';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { all } from './db.ts';
import { problemsOf } from './errors.ts';
import type { Problem } from './errors.ts';
import { AMS_3H, EXTERNAL, slotAt, slotIndex } from './models.ts';

const MQTT_PORT = Number(process.env.BAMBU_MQTT_PORT || 8883);
const FTP_PORT = Number(process.env.BAMBU_FTP_PORT || 990);

export const ACTIVE_STATES = ['RUNNING', 'PREPARE', 'SLICING', 'PAUSE'];
export const RTSP_MODELS = ['X1C', 'X1E', 'X1', 'H2D', 'H2S', 'P2S', 'H3C'];
/** Models without a chamber temperature sensor: they report a meaningless fixed value. */
const NO_CHAMBER_SENSOR = ['P1P', 'P1S', 'A1', 'A1 mini'];

export interface Tray { ams_id: number; tray_id: number; type: string; color: string; name: string; remain: number; uuid: string; weight: number; nozzle?: number }
export interface PrinterState {
  id: number; online: boolean; error: string | null; updated: number;
  gcode_state: string; percent: number; remaining_min: number; layer: number; total_layers: number;
  nozzle: number; nozzle_target: number; bed: number; bed_target: number; chamber: number | null;
  job_name: string; speed_level: number; light: boolean; problems: Problem[];
  ams: { id: number; humidity: string; temp: string; trays: Tray[] }[]; external: Tray | null; tray_now: number;
}

function merge(target: any, src: any) {
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) merge(target[k], v);
    else target[k] = v;
  }
}

const num = (v: any, d = 0) => (v === undefined || v === null || v === '' || isNaN(Number(v)) ? d : Number(v));

/** Newer printers pack a temperature and its target into one number. */
const unpack = (v: any) => (v === undefined || v === null || isNaN(Number(v)) ? undefined : { now: Number(v) & 0xffff, target: Number(v) >>> 16 });

/** The H3C's slot in use, as [unit, slot]. Its plain "tray_now" only counts the slots of the AMS 3H, so the toolhead's own report goes first. */
function slotInUse3h(r: any): [number, number] | null {
  const snow = r.device?.extruder?.info?.[0]?.snow;
  if (snow !== undefined) return (Number(snow) & 0xff) < 9 ? [Number(snow) >> 8, Number(snow) & 0xff] : null;
  const now = num(r.ams?.tray_now, 255);
  return now < 9 ? [AMS_3H, now] : null;
}

/** Nozzle size of the H3C tool that a slot of the AMS 3H feeds, if the printer reports it. Docked tools are numbered from 16; the mounted one is 0. */
function toolNozzle(r: any, slot: number): number | undefined {
  const tools: any[] = r.device?.nozzle?.info ?? [];
  const inUse = slotInUse3h(r);
  const tool = tools.find((n) => Number(n.id) === 16 + slot) ?? (inUse?.[0] === AMS_3H && inUse[1] === slot ? tools.find((n) => Number(n.id) === 0) : undefined);
  return num(tool?.diameter) || undefined;
}

function toTray(t: any, ams_id: number): Tray {
  return {
    ams_id,
    tray_id: num(t.id),
    type: t.tray_type || '',
    color: t.tray_color ? '#' + String(t.tray_color).slice(0, 6) : '',
    name: t.tray_sub_brands || t.tray_id_name || '',
    remain: num(t.remain, -1),
    // Bambu spools carry an RFID tag with a unique id; other spools report zeros.
    uuid: /^0*$/.test(String(t.tray_uuid ?? '')) ? '' : String(t.tray_uuid),
    weight: num(t.tray_weight),
  };
}

export class PrinterConn extends EventEmitter {
  row: any;
  client: MqttClient | null = null;
  raw: any = {};
  online = false;
  error: string | null = null;
  updated = 0;
  private seq = 1;

  constructor(row: any) {
    super();
    this.row = row;
  }

  connect() {
    const { ip, serial, access_code } = this.row;
    const c = mqtt.connect(`mqtts://${ip}:${MQTT_PORT}`, {
      username: 'bblp',
      password: access_code,
      clientId: 'printdeck-' + randomBytes(4).toString('hex'),
      rejectUnauthorized: false, // printers use a certificate signed by Bambu's own CA, addressed by serial
      reconnectPeriod: 10_000,
      connectTimeout: 10_000,
      keepalive: 30,
    });
    this.client = c;
    c.on('connect', () => {
      this.online = true;
      this.error = null;
      c.subscribe(`device/${serial}/report`);
      this.send({ pushing: { command: 'pushall' } });
      this.emit('state');
    });
    c.on('message', (_t, payload) => {
      try {
        const msg = JSON.parse(payload.toString());
        if (msg.print) {
          merge(this.raw, msg.print);
          this.updated = Date.now();
          this.emit('state');
        }
      } catch {}
    });
    const down = (err?: Error) => {
      if (err?.message) this.error = /not authorized|bad user/i.test(err.message) ? 'Wrong access code' : err.message;
      if (this.online) {
        this.online = false;
        this.emit('state');
      } else if (err) this.emit('state');
    };
    c.on('error', down);
    c.on('close', () => down());
    c.on('offline', () => down());
  }

  close() {
    this.removeAllListeners();
    this.client?.end(true);
    this.client = null;
    this.online = false;
  }

  send(body: Record<string, any>) {
    if (!this.client || !this.online) throw new Error('Printer is offline');
    for (const v of Object.values(body)) v.sequence_id = String(this.seq++);
    this.client.publish(`device/${this.row.serial}/request`, JSON.stringify(body));
  }

  command(action: string, value?: any) {
    switch (action) {
      case 'pause':
      case 'resume':
      case 'stop':
        return this.send({ print: { command: action, param: '' } });
      case 'speed':
        if (![1, 2, 3, 4].includes(Number(value))) throw new Error('Speed must be 1-4');
        return this.send({ print: { command: 'print_speed', param: String(value) } });
      case 'light':
        return this.send({
          system: { command: 'ledctrl', led_node: 'chamber_light', led_mode: value ? 'on' : 'off', led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0 },
        });
      case 'refresh':
        return this.send({ pushing: { command: 'pushall' } });
      default:
        throw new Error('Unknown command');
    }
  }

  /** Opens a connection to the printer's file storage. The caller closes it. */
  async ftp() {
    const ftp = new FtpClient(60_000);
    try {
      await ftp.access({
        host: this.row.ip,
        port: FTP_PORT,
        user: 'bblp',
        password: this.row.access_code,
        secure: 'implicit',
        secureOptions: { rejectUnauthorized: false },
      });
      return ftp;
    } catch (e) {
      ftp.close();
      throw e;
    }
  }

  async upload(localPath: string, remoteName: string) {
    const ftp = await this.ftp();
    try {
      await ftp.uploadFrom(localPath, '/' + remoteName);
    } finally {
      ftp.close();
    }
  }

  /** Uploads a sliced .3mf and starts printing one of its plates. */
  async startPrint(localPath: string, name: string, plate: number, amsMapping: number[], opts: any = {}) {
    if (!this.online) throw new Error('Printer is offline');
    const remote = name.replace(/[^\w.\- ()]/g, '_').replace(/(\.gcode)?\.3mf$/i, '') + '.gcode.3mf';
    await this.upload(localPath, remote);
    const useAms = amsMapping.some((m) => m >= 0 && m < 254);
    const h3c = this.row.model === 'H3C';
    const level = opts.bed_levelling === undefined || !!opts.bed_levelling; // the app sends 0 when it is turned off
    if (h3c && amsMapping.includes(254)) throw new Error('Printing from an external spool is not supported on the H3C');
    // A list longer than this leaves the H3C hanging at the start of the print.
    if (amsMapping.length > 32) throw new Error('This file has more than 32 filaments');
    const url = RTSP_MODELS.includes(this.row.model) ? `ftp:///${remote}` : `file:///sdcard/${remote}`;
    this.send({
      print: {
        command: 'project_file',
        param: `Metadata/plate_${plate}.gcode`,
        project_id: '0', profile_id: '0', task_id: '0', subtask_id: '0',
        subtask_name: path.basename(remote, '.gcode.3mf'),
        file: '', url, md5: '',
        timelapse: !!opts.timelapse,
        bed_type: 'auto',
        bed_levelling: level,
        flow_cali: !!opts.flow_cali,
        vibration_cali: !!opts.vibration_cali,
        layer_inspect: !!opts.layer_inspect,
        ams_mapping: amsMapping,
        use_ams: useAms,
        // The H3C also wants each slot as a unit and a slot, and lines up its tools when it finds that necessary (2 = automatic).
        ...(h3c ? {
          ams_mapping2: amsMapping.map((m) => { const s = slotAt(m); return { ams_id: s?.ams_id ?? 255, slot_id: s?.tray_id ?? 255 }; }),
          bed_leveling: level, auto_bed_leveling: level ? 1 : 0,
          nozzle_offset_cali: 2, extrude_cali_flag: 2, extrude_cali_manual_mode: 0,
        } : {}),
      },
    });
  }

  state(): PrinterState {
    const r = this.raw;
    const h3c = this.row.model === 'H3C';
    const inUse = h3c ? slotInUse3h(r) : null;
    const nozzle = unpack(r.device?.extruder?.info?.[0]?.temp);
    const bed = unpack(r.device?.bed?.info?.temp);
    const chamber = r.chamber_temper ?? unpack(r.device?.ctc?.info?.temp)?.now;
    const ams = (r.ams?.ams ?? []).map((a: any) => ({
      id: num(a.id),
      humidity: String(a.humidity ?? ''),
      temp: String(a.temp ?? ''),
      trays: (a.tray ?? []).map((t: any) => ({ ...toTray(t, num(a.id)), nozzle: h3c && num(a.id) === AMS_3H ? toolNozzle(r, num(t.id)) : undefined })),
    }));
    return {
      id: this.row.id,
      online: this.online,
      error: this.online ? null : this.error,
      updated: this.updated,
      gcode_state: this.online ? r.gcode_state || 'UNKNOWN' : 'OFFLINE',
      percent: num(r.mc_percent),
      remaining_min: num(r.mc_remaining_time),
      layer: num(r.layer_num),
      total_layers: num(r.total_layer_num),
      nozzle: num(r.nozzle_temper ?? nozzle?.now),
      nozzle_target: num(r.nozzle_target_temper ?? nozzle?.target),
      bed: num(r.bed_temper ?? bed?.now),
      bed_target: num(r.bed_target_temper ?? bed?.target),
      chamber: chamber === undefined || NO_CHAMBER_SENSOR.includes(this.row.model) ? null : num(chamber),
      job_name: r.subtask_name || r.gcode_file || '',
      speed_level: num(r.spd_lvl, 2),
      light: (r.lights_report ?? []).some((l: any) => l.node === 'chamber_light' && l.mode === 'on'),
      problems: problemsOf(r),
      ams,
      // The H3C has an external input on every tool, which this app does not handle.
      external: r.vt_tray && !h3c ? toTray({ ...r.vt_tray, id: 254 }, EXTERNAL) : null,
      tray_now: !h3c ? num(r.ams?.tray_now, 255) : inUse && inUse[0] !== 255 ? slotIndex({ ams_id: inUse[0], tray_id: inUse[1] }) : 255,
    };
  }
}

class PrinterManager extends EventEmitter {
  conns = new Map<number, PrinterConn>();

  start() {
    for (const row of all('SELECT * FROM printers')) this.sync(row);
  }

  /** (Re)connects a printer after it was added or edited. */
  sync(row: any) {
    this.conns.get(row.id)?.close();
    this.conns.delete(row.id);
    const conn = new PrinterConn(row);
    this.conns.set(row.id, conn);
    conn.on('state', () => this.emit('state', conn));
    if (row.enabled) conn.connect();
    this.emit('state', conn);
  }

  remove(id: number) {
    this.conns.get(id)?.close();
    this.conns.delete(id);
  }

  get(id: number): PrinterConn {
    const c = this.conns.get(Number(id));
    if (!c) throw Object.assign(new Error('Printer not found'), { statusCode: 404 });
    return c;
  }

  states(): PrinterState[] {
    return [...this.conns.values()].map((c) => c.state());
  }
}

export const printers = new PrinterManager();
