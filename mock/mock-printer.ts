// A simulated Bambu Lab printer for development: MQTT status and commands, FTPS upload and a camera stream.
// Run with `npm run mock`, then add a printer in the app with IP 127.0.0.1, the serial and access code below,
// and start the app with BAMBU_FTP_PORT=9990. With MOCK_MODEL=H3C it acts as an H3C, and MOCK_HOST (for example 127.0.0.2)
// lets a second printer run beside the first on the same ports.
import * as aedesModule from 'aedes';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';

const H3C = process.env.MOCK_MODEL === 'H3C';
const HOST = process.env.MOCK_HOST || '127.0.0.1';
const SERIAL = process.env.MOCK_SERIAL || (H3C ? '32X00A000000001' : '01P00A000000001');
const CODE = process.env.MOCK_CODE || '12345678';
const MQTT_PORT = Number(process.env.MOCK_MQTT_PORT || 8883);
const FTP_PORT = Number(process.env.MOCK_FTP_PORT || 9990);
const CAM_PORT = Number(process.env.MOCK_CAMERA_PORT || 6000);
const PRINT_SECONDS = Number(process.env.MOCK_PRINT_SECONDS || 40);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-printer-'));
execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${dir}/key.pem -out ${dir}/cert.pem -days 30 -subj /CN=${SERIAL}`, { stdio: 'ignore' });
const creds = { key: fs.readFileSync(`${dir}/key.pem`), cert: fs.readFileSync(`${dir}/cert.pem`) };
fs.mkdirSync(`${dir}/sdcard`);

// ----- Printer state -----
const st: any = {
  gcode_state: 'IDLE', mc_percent: 0, mc_remaining_time: 0, layer_num: 0, total_layer_num: 0,
  nozzle_temper: 24, nozzle_target_temper: 0, bed_temper: 23, bed_target_temper: 0, chamber_temper: 26,
  subtask_name: '', gcode_file: '', spd_lvl: 2, print_error: 0, hms: [], wifi_signal: '-48dBm',
  lights_report: [{ node: 'chamber_light', mode: 'on' }],
  ams: {
    tray_now: '255',
    ams: [{
      id: '0', humidity: '4', temp: '25.5',
      tray: [
        { id: '0', tray_type: 'PLA', tray_sub_brands: 'PLA Basic', tray_color: 'FFFFFFFF', remain: 80 },
        { id: '1', tray_type: 'PLA', tray_sub_brands: 'PLA Matte', tray_color: '000000FF', remain: 55 },
        { id: '2', tray_type: 'PETG', tray_sub_brands: 'PETG HF', tray_color: 'F2754EFF', remain: 30, tray_uuid: '5A3C1E0F9B7D4A62B1C8E4F0A6D29B31', tray_weight: '1000' },
        { id: '3' },
      ],
    }],
  },
  vt_tray: { id: '254', tray_type: '', tray_color: '00000000', remain: 0 },
};
// The H3C: nine slots in one unit, each with its own tool, and temperatures and the slot in use reported per device part.
const tool = (slot: number) => ({ id: 16 + slot, diameter: slot === 5 ? 0.6 : 0.4 });
if (H3C) {
  for (const k of ['nozzle_temper', 'nozzle_target_temper', 'chamber_temper', 'vt_tray']) delete st[k];
  const loaded: Record<number, any> = {
    0: { tray_type: 'PLA', tray_sub_brands: 'PLA Basic', tray_color: 'FFFFFFFF', remain: 90 },
    2: { tray_type: 'PETG', tray_sub_brands: 'PETG HF', tray_color: '1E63D0FF', remain: 70 },
    5: { tray_type: 'ASA', tray_sub_brands: 'ASA', tray_color: '808080FF', remain: 60 },
    8: { tray_type: 'PLA', tray_sub_brands: 'PLA Matte', tray_color: '000000FF', remain: 40 },
  };
  st.ams.ams = [{ id: '32', humidity: '4', temp: '24.0', tray: Array.from({ length: 9 }, (_, i) => ({ id: String(i), ...loaded[i] })) }];
  st.device = { extruder: { info: [{ id: 0, temp: 24, snow: 65535 }] }, nozzle: { info: Array.from({ length: 9 }, (_, i) => tool(i)) }, ctc: { info: { temp: (45 << 16) + 31 } } };
}
/** Puts the tool of a slot in the toolhead, where it is numbered 0, or docks it again. */
function mount(slot: number | null) {
  st.ams.tray_now = String(slot ?? 255);
  if (!H3C) return;
  st.device.extruder.info[0].snow = slot === null ? 65535 : (32 << 8) + slot;
  st.device.nozzle.info = Array.from({ length: 9 }, (_, i) => ({ ...tool(i), id: i === slot ? 0 : 16 + i }));
}
/** What the H3C does not accept: slots that are not its own, or a list of units and slots that says something else. */
const refused = (p: any) => H3C && !(p.ams_mapping?.length <= 32 && p.ams_mapping2?.length === p.ams_mapping.length && p.ams_mapping.every((m: number, i: number) => {
  const to = p.ams_mapping2[i];
  return m === -1 ? to.ams_id === 255 && to.slot_id === 255 : m >= 28 && m <= 36 && to.ams_id === 32 && to.slot_id === m - 28;
}));
let elapsed = 0;
let activeTray = 0;

const am: any = aedesModule;
const aedes: any = await am.Aedes.createBroker();
aedes.authenticate = (_c: any, user: any, pass: any, cb: any) => cb(null, user === 'bblp' && pass?.toString() === CODE);
const report = (body: any) => aedes.publish({ cmd: 'publish', topic: `device/${SERIAL}/report`, payload: Buffer.from(JSON.stringify(body)), qos: 0, retain: false, dup: false }, () => {});
const push = () => report({ print: { ...st, command: 'push_status', msg: 0 } });

aedes.on('publish', (packet: any, client: any) => {
  if (!client || packet.topic !== `device/${SERIAL}/request`) return;
  let msg: any;
  try { msg = JSON.parse(packet.payload.toString()); } catch { return; }
  const p = msg.print;
  if (msg.pushing?.command === 'pushall') return push();
  if (msg.system?.command === 'ledctrl') st.lights_report = [{ node: msg.system.led_node, mode: msg.system.led_mode }];
  // Development only: {"print":{"command":"mock_fail"}} makes the running print fail with "AMS filament ran out".
  if (p?.command === 'mock_fail' && st.gcode_state === 'RUNNING') Object.assign(st, { gcode_state: 'FAILED', print_error: 0x07008011, hms: [{ attr: 0x07008000, code: 0x00020011 }], nozzle_target_temper: 0, bed_target_temper: 0 });
  if (p?.command === 'print_speed') st.spd_lvl = Number(p.param);
  if (p?.command === 'pause' && st.gcode_state === 'RUNNING') st.gcode_state = 'PAUSE';
  if (p?.command === 'resume' && st.gcode_state === 'PAUSE') st.gcode_state = 'RUNNING';
  if (p?.command === 'stop' && ['RUNNING', 'PAUSE', 'PREPARE'].includes(st.gcode_state)) Object.assign(st, { gcode_state: 'FAILED', nozzle_target_temper: 0, bed_target_temper: 0 });
  if (p?.command === 'project_file') {
    const file = decodeURIComponent(String(p.url).replace(/^(ftp:\/\/\/|file:\/\/\/sdcard\/)/, ''));
    if (!fs.existsSync(path.join(dir, 'sdcard', file))) {
      console.log('project_file: not on SD card:', file);
      st.print_error = 83902467;
    } else if (refused(p)) {
      console.log('project_file: wrong slots for an H3C', JSON.stringify(p));
      st.print_error = 83902467;
    } else {
      console.log('Starting print', file, 'plate', p.param, 'ams_mapping', JSON.stringify(p.ams_mapping));
      elapsed = 0;
      const first = (p.ams_mapping ?? []).find((m: number) => m >= 0 && m < 254) ?? 0;
      activeTray = H3C ? first - 28 : first;
      Object.assign(st, { ams_mapping: p.ams_mapping, plate_idx: Number(/plate_(\d+)/.exec(p.param || '')?.[1] || 1), gcode_state: 'PREPARE', subtask_name: p.subtask_name, gcode_file: file, mc_percent: 0, layer_num: 0, total_layer_num: 120, print_error: 0, hms: [], nozzle_target_temper: 220, bed_target_temper: 55, mc_remaining_time: Math.ceil(PRINT_SECONDS / 60) });
      mount(activeTray);
    }
  }
  console.log('command:', JSON.stringify(msg).slice(0, 160));
  push();
});

setInterval(() => {
  const heat = (cur: number, target: number, room: number) => +(cur + ((target || room) - cur) * 0.25).toFixed(1);
  if (H3C) {
    const e = st.device.extruder.info[0];
    const target = st.nozzle_target_temper || 0;
    e.temp = target * 65536 + Math.round(heat(e.temp & 0xffff, target, 24));
  } else st.nozzle_temper = heat(st.nozzle_temper, st.nozzle_target_temper, 24);
  st.bed_temper = heat(st.bed_temper, st.bed_target_temper, 23);
  if (st.gcode_state === 'PREPARE' && ++elapsed >= 4) { st.gcode_state = 'RUNNING'; elapsed = 0; }
  else if (st.gcode_state === 'RUNNING') {
    elapsed++;
    st.mc_percent = Math.min(100, Math.round((elapsed / PRINT_SECONDS) * 100));
    st.layer_num = Math.round((st.mc_percent / 100) * st.total_layer_num);
    st.mc_remaining_time = Math.ceil((PRINT_SECONDS - elapsed) / 60);
    if (elapsed >= PRINT_SECONDS) {
      const tray = st.ams.ams[0].tray[activeTray];
      if (tray?.remain) tray.remain -= 2;
      Object.assign(st, { gcode_state: 'FINISH', nozzle_target_temper: 0, bed_target_temper: 0, mc_remaining_time: 0 });
      mount(null);
      console.log('Print finished');
    }
  }
  push();
}, 1000);

tls.createServer(creds, aedes.handle).listen(MQTT_PORT, HOST, () => console.log(`MQTT  :${MQTT_PORT}  serial ${SERIAL}  access code ${CODE}`));

// ----- Minimal implicit-TLS FTP server (upload only) -----
tls.createServer(creds, (sock) => {
  let pasv: tls.Server | null = null;
  let data: Promise<tls.TLSSocket> | null = null;
  let authed = false;
  const say = (line: string) => sock.write(line + '\r\n');
  say('220 Mock printer FTP');
  let buf = '';
  sock.on('error', () => {});
  sock.on('data', async (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const [cmd, ...rest] = line.split(' ');
      const arg = rest.join(' ');
      switch (cmd.toUpperCase()) {
        case 'USER': say('331 Password required'); break;
        case 'PASS': authed = arg === CODE; say(authed ? '230 Logged in' : '530 Login incorrect'); break;
        case 'PBSZ': case 'PROT': case 'TYPE': case 'STRU': case 'CWD': say('200 OK'); break;
        case 'SYST': say('215 UNIX'); break;
        case 'PWD': say('257 "/"'); break;
        case 'SIZE': {
          const f = path.join(dir, 'sdcard', path.basename(arg));
          say(authed && fs.existsSync(f) ? `213 ${fs.statSync(f).size}` : '550 No such file');
          break;
        }
        case 'RETR': {
          const f = path.join(dir, 'sdcard', path.basename(arg));
          if (!authed || !data || !fs.existsSync(f)) { say('550 No such file'); break; }
          say('150 Sending');
          const ds = await data;
          fs.createReadStream(f).pipe(ds);
          ds.on('close', () => { say('226 Transfer complete'); pasv?.close(); });
          break;
        }
        case 'FEAT': say('211 No features'); break;
        case 'QUIT': say('221 Bye'); sock.end(); break;
        case 'PASV': {
          if (!authed) { say('530 Not logged in'); break; }
          pasv?.close();
          data = new Promise((resolve) => { pasv = tls.createServer(creds, resolve).listen(0, HOST); });
          await new Promise((r) => pasv!.once('listening', r));
          const port = (pasv!.address() as any).port;
          say(`227 Entering Passive Mode (${HOST.replaceAll('.', ',')},${port >> 8},${port & 255})`);
          break;
        }
        case 'STOR': {
          if (!authed || !data) { say('425 Use PASV first'); break; }
          say('150 Ready');
          const ds = await data;
          const out = fs.createWriteStream(path.join(dir, 'sdcard', path.basename(arg)));
          ds.pipe(out);
          out.on('finish', () => { console.log('FTP upload:', path.basename(arg), out.bytesWritten, 'bytes'); say('226 Transfer complete'); pasv?.close(); });
          break;
        }
        default: say('502 Not implemented');
      }
    }
  });
}).listen(FTP_PORT, HOST, () => console.log(`FTPS  :${FTP_PORT}`));

// ----- Camera: P1/A1 style JPEG frames -----
let frames: Buffer[] = [];
try {
  execSync(`ffmpeg -loglevel error -f lavfi -i testsrc=size=640x360:rate=1 -frames:v 5 -q:v 8 ${dir}/f%d.jpg`, { stdio: 'ignore' });
  frames = [1, 2, 3, 4, 5].map((n) => fs.readFileSync(`${dir}/f${n}.jpg`));
} catch { console.log('ffmpeg not found: camera mock disabled'); }
if (frames.length) {
  tls.createServer(creds, (sock) => {
    let n = 0;
    let timer: NodeJS.Timeout | undefined;
    sock.on('error', () => {});
    sock.once('data', (auth) => {
      if (auth.length < 80 || auth.subarray(48, 80).toString('ascii').replace(/\0+$/, '') !== CODE) return sock.destroy();
      timer = setInterval(() => {
        const img = frames[n++ % frames.length];
        const head = Buffer.alloc(16);
        head.writeUInt32LE(img.length, 0);
        sock.write(Buffer.concat([head, img]));
      }, 1000);
    });
    sock.on('close', () => clearInterval(timer));
  }).listen(CAM_PORT, HOST, () => console.log(`Camera :${CAM_PORT}`));
}
