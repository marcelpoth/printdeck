import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const PASSWORD = 'test-password-1';
const NODE_ARGS = ['--disable-warning=ExperimentalWarning'];

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => resolve(port)); });
  });
}

export async function until<T>(what: string, check: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await check();
      if (v) return v;
    } catch {
      // not there yet
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(200);
  }
}

/** A signed-in (or anonymous) client that keeps its session cookie. */
export class Client {
  cookie = '';
  base: string;
  constructor(base: string) { this.base = base; }
  async raw(method: string, url: string, body?: any): Promise<Response> {
    const form = body instanceof FormData;
    const res = await fetch(this.base + url, {
      method,
      headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...(body !== undefined && !form ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    });
    const set = res.headers.getSetCookie?.() ?? [];
    if (set.length) this.cookie = set.map((c) => c.split(';')[0]).join('; ');
    return res;
  }
  /** Returns [status, parsed body]. */
  async call(method: string, url: string, body?: any): Promise<[number, any]> {
    const res = await this.raw(method, url, body);
    const text = await res.text();
    try { return [res.status, JSON.parse(text)]; } catch { return [res.status, text]; }
  }
  get = (url: string) => this.call('GET', url);
  post = (url: string, body: any = {}) => this.call('POST', url, body);
  put = (url: string, body: any = {}) => this.call('PUT', url, body);
  del = (url: string) => this.call('DELETE', url);
}

export interface App { base: string; dir: string; owner: Client; client: () => Client; stop: (keep?: boolean) => Promise<void> }

function stopChild(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill();
    setTimeout(() => child.kill('SIGKILL'), 3000).unref();
  });
}

/** Starts PrintDeck on a free port with an empty data folder, signed in as the owner. */
export async function startApp(env: Record<string, string> = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'printdeck-test-'))): Promise<App> {
  const port = await freePort();
  let log = '';
  const child = spawn(process.execPath, [...NODE_ARGS, 'server/index.ts'], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: dir, PORT: String(port), ADMIN_PASSWORD: PASSWORD, TZ: 'UTC', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d) => { log += d; });
  child.stderr!.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  const owner = new Client(base);
  try {
    await until('the app to start', async () => child.exitCode === null && (await fetch(base + '/api/auth/status')).ok);
  } catch (e) {
    await stopChild(child);
    throw new Error(`${(e as Error).message}\n${log}`);
  }
  const [status] = await owner.post('/api/auth/login', { password: PASSWORD });
  if (status !== 200) throw new Error('Could not sign in to the test app');
  return {
    base, dir, owner, client: () => new Client(base),
    stop: async (keep = false) => { await stopChild(child); if (!keep) fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

/** Starts the simulated Bambu printer on free ports. An H3C runs beside a P1S when it is given the same ports, on another local address. */
export async function startMockPrinter(seconds = 4, model: 'P1S' | 'H3C' = 'P1S', ports?: number[]) {
  const [mqtt, ftp, camera] = ports ?? [await freePort(), await freePort(), await freePort()];
  const host = model === 'H3C' ? '127.0.0.2' : '127.0.0.1';
  const child = spawn(process.execPath, [...NODE_ARGS, 'mock/mock-printer.ts'], {
    cwd: ROOT, env: { ...process.env, MOCK_MQTT_PORT: String(mqtt), MOCK_FTP_PORT: String(ftp), MOCK_CAMERA_PORT: String(camera), MOCK_PRINT_SECONDS: String(seconds), MOCK_MODEL: model, MOCK_HOST: host }, stdio: 'ignore',
  });
  await until('the simulated printer', () => new Promise<boolean>((resolve) => {
    const s = net.connect(mqtt, host, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
  }));
  return {
    ports: [mqtt, ftp, camera],
    env: { BAMBU_MQTT_PORT: String(mqtt), BAMBU_FTP_PORT: String(ftp), BAMBU_CAMERA_PORT: String(camera) },
    printer: { name: model === 'P1S' ? 'Test printer' : 'Test H3C', model, ip: host, serial: model === 'P1S' ? '01P00A000000001' : '32X00A000000001', access_code: '12345678' },
    stop: () => stopChild(child),
  };
}

export const SAMPLE = path.join(ROOT, 'test/fixtures/sample.gcode.3mf');
export function sampleUpload(name = 'sample.gcode.3mf') {
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(SAMPLE)]), name);
  return form;
}

/** A zip file without compression. */
function zip(files: Record<string, Buffer>): Buffer {
  const parts: Buffer[] = [];
  const index: Buffer[] = [];
  let at = 0;
  for (const [name, data] of Object.entries(files)) {
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4);
    head.writeUInt32LE(crc32(data), 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); head.copy(entry, 6, 4, 30); entry.writeUInt32LE(at, 42);
    parts.push(head, Buffer.from(name), data);
    index.push(entry, Buffer.from(name));
    at += 30 + name.length + data.length;
  }
  const dir = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, dir, end]);
}

/** A sliced file with several plates. Each plate lists its filaments; the picture of plate N is the text "picture N" unless given. */
export function platesUpload(name: string, plates: { id: number; type: string; color: string; used_g: number }[][], pictures?: Buffer[], slicer: { code?: string; nozzle?: number } = {}) {
  const config = plates.map((used, i) => `<plate><metadata key="index" value="${i + 1}"/>${slicer.code ? `<metadata key="printer_model_id" value="${slicer.code}"/>` : ''}${slicer.nozzle ? `<metadata key="nozzle_diameters" value="${slicer.nozzle}"/>` : ''}<metadata key="prediction" value="3600"/><metadata key="weight" value="${used.reduce((a, f) => a + f.used_g, 0)}"/>${used.map((f) => `<filament id="${f.id}" type="${f.type}" color="${f.color}" used_g="${f.used_g}"/>`).join('')}</plate>`).join('');
  const files: Record<string, Buffer> = { 'Metadata/slice_info.config': Buffer.from(`<config>${config}</config>`) };
  plates.forEach((_, i) => {
    files[`Metadata/plate_${i + 1}.gcode`] = Buffer.from('G28\n');
    files[`Metadata/plate_${i + 1}.png`] = pictures?.[i] ?? Buffer.from(`picture ${i + 1}`);
  });
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(zip(files))]), name);
  return form;
}
