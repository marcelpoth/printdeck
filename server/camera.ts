import tls from 'node:tls';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { RTSP_MODELS } from './bambu.ts';

const IDLE_MS = 30_000;
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

/** Keeps the latest camera frame for a printer while someone is watching. */
class Camera {
  frame: Buffer | null = null;
  lastRequest = Date.now();
  private socket: tls.TLSSocket | null = null;
  private proc: ChildProcess | null = null;
  private timer: NodeJS.Timeout;
  private stopped = false;
  private row: any;
  private onStop: () => void;

  constructor(row: any, onStop: () => void) {
    this.row = row;
    this.onStop = onStop;
    const mode = row.camera === 'auto' ? (RTSP_MODELS.includes(row.model) ? 'rtsp' : 'jpeg') : row.camera;
    if (mode === 'rtsp') this.startRtsp();
    else this.startJpeg();
    this.timer = setInterval(() => {
      if (Date.now() - this.lastRequest > IDLE_MS) this.stop();
    }, 5000);
  }

  /** P1 / A1 series: length-prefixed JPEG frames over TLS on port 6000. */
  private startJpeg() {
    const auth = Buffer.alloc(80);
    auth.writeUInt32LE(0x40, 0);
    auth.writeUInt32LE(0x3000, 4);
    auth.write('bblp', 16, 'ascii');
    auth.write(String(this.row.access_code), 48, 'ascii');
    const s = tls.connect({ host: this.row.ip, port: Number(process.env.BAMBU_CAMERA_PORT || 6000), rejectUnauthorized: false });
    this.socket = s;
    let buf = Buffer.alloc(0);
    s.on('secureConnect', () => s.write(auth));
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 16) {
        const size = buf.readUInt32LE(0);
        if (size > 10_000_000) return this.stop();
        if (buf.length < 16 + size) break;
        const img = buf.subarray(16, 16 + size);
        if (img.subarray(0, 2).equals(SOI)) this.frame = Buffer.from(img);
        buf = buf.subarray(16 + size);
      }
    });
    s.on('error', () => this.stop());
    s.on('close', () => this.stop());
  }

  /** X1 / H2 series: RTSP stream, converted to JPEG frames by ffmpeg. */
  private startRtsp() {
    const url = `rtsps://bblp:${this.row.access_code}@${this.row.ip}:322/streaming/live/1`;
    const p = spawn('ffmpeg', ['-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', url, '-vf', 'fps=2,scale=1280:-2', '-q:v', '6', '-f', 'image2pipe', '-c:v', 'mjpeg', '-'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    this.proc = p;
    let buf = Buffer.alloc(0);
    p.stdout!.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const start = buf.indexOf(SOI);
        const end = start < 0 ? -1 : buf.indexOf(EOI, start + 2);
        if (end < 0) break;
        this.frame = Buffer.from(buf.subarray(start, end + 2));
        buf = buf.subarray(end + 2);
      }
      if (buf.length > 20_000_000) buf = Buffer.alloc(0);
    });
    p.on('error', () => this.stop());
    p.on('exit', () => this.stop());
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    this.socket?.destroy();
    this.proc?.kill('SIGKILL');
    this.onStop();
  }
}

const cameras = new Map<number, Camera>();
const stoppedAt = new Map<number, number>();

export function cameraFrame(row: any): Buffer | null {
  if (row.camera === 'off') return null;
  let cam = cameras.get(row.id);
  if (!cam) {
    // After a stream ends or fails, wait a little before reconnecting.
    if (Date.now() - (stoppedAt.get(row.id) ?? 0) < 5000) return null;
    cam = new Camera(row, () => {
      cameras.delete(row.id);
      stoppedAt.set(row.id, Date.now());
    });
    cameras.set(row.id, cam);
  }
  cam.lastRequest = Date.now();
  return cam.frame;
}

export function stopCamera(id: number) {
  cameras.get(id)?.stop();
}
