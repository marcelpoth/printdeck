import tls from 'node:tls';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { RTSP_MODELS } from './bambu.ts';

const IDLE_MS = 30_000;
const STALL_MS = 30_000;
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

/** Keeps the latest camera frame for a printer while someone is watching. */
class Camera {
  frame: Buffer | null = null;
  lastRequest = Date.now();
  lastFrame = Date.now();
  problem = '';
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
      else if (Date.now() - this.lastFrame > STALL_MS) this.stop(this.frame ? 'The camera stopped sending images.' : this.problem || 'Connected to the camera, but the printer sent no image.');
    }, 5000);
  }

  /** P1 / A1 series: length-prefixed JPEG frames over TLS on port 6000. */
  private startJpeg() {
    const auth = Buffer.alloc(80);
    auth.writeUInt32LE(0x40, 0);
    auth.writeUInt32LE(0x3000, 4);
    auth.write('bblp', 16, 'ascii');
    auth.write(String(this.row.access_code), 48, 'ascii');
    const port = Number(process.env.BAMBU_CAMERA_PORT || 6000);
    const s = tls.connect({ host: this.row.ip, port, rejectUnauthorized: false });
    this.socket = s;
    s.setTimeout(10_000, () => !connected && this.stop(`No answer from the printer's camera. It shows its camera to one app at a time: close the camera view in Bambu Studio, OrcaSlicer or Bambu Handy. If none is open, check that TrueNAS can reach the printer on port ${port}.`));
    let buf = Buffer.alloc(0);
    let connected = false;
    s.on('secureConnect', () => {
      connected = true;
      s.write(auth);
    });
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 16) {
        const size = buf.readUIntLE(0, 3);
        if (buf.length < 16 + size) break;
        const img = buf.subarray(16, 16 + size);
        if (img.subarray(0, 2).equals(SOI)) this.gotFrame(img);
        else this.problem = `The camera sent data that is not an image (${buf.subarray(0, 24).toString('hex')}).`;
        buf = buf.subarray(16 + size);
      }
    });
    s.on('error', (e: any) => this.stop(connected ? `Camera connection error: ${e.message}` : `Could not connect to the printer's camera port (${port}): ${e.code || e.message}`));
    s.on('close', () =>
      this.stop(this.frame ? 'The printer closed the camera connection.' : this.problem || 'The printer refused the camera connection. Close the camera view in other apps (Bambu Studio, OrcaSlicer, Bambu Handy), and check the access code.'),
    );
  }

  /** X1 / H2 series: RTSP stream, converted to JPEG frames by ffmpeg. */
  private startRtsp() {
    const url = `rtsps://bblp:${this.row.access_code}@${this.row.ip}:322/streaming/live/1`;
    const p = spawn('ffmpeg', ['-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', url, '-vf', 'fps=2,scale=1280:-2', '-q:v', '6', '-f', 'image2pipe', '-c:v', 'mjpeg', '-'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = p;
    let buf = Buffer.alloc(0);
    let stderr = '';
    p.stderr!.on('data', (d) => (stderr = (stderr + d).slice(-400)));
    p.stdout!.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const start = buf.indexOf(SOI);
        const end = start < 0 ? -1 : buf.indexOf(EOI, start + 2);
        if (end < 0) break;
        this.gotFrame(buf.subarray(start, end + 2));
        buf = buf.subarray(end + 2);
      }
      if (buf.length > 20_000_000) buf = Buffer.alloc(0);
    });
    p.on('error', (e) => this.stop(`Could not run ffmpeg for the video stream: ${e.message}`));
    p.on('exit', () => this.stop(`The video stream ended. ${stderr.replace(/bblp:[^@\s]*@/g, '').trim().split('\n').pop() || 'Check that LAN Mode Liveview is turned on in the printer settings.'}`));
  }

  private gotFrame(img: Buffer) {
    this.frame = Buffer.from(img);
    this.lastFrame = Date.now();
    this.problem = '';
    problems.delete(this.row.id);
  }

  /** Ends the stream. A reason is given when it ended because of a problem rather than because nobody is watching. */
  stop(reason?: string) {
    if (this.stopped) return;
    this.stopped = true;
    if (reason) {
      if (problems.get(this.row.id) !== reason) console.warn(`Camera of printer "${this.row.name}": ${reason}`);
      problems.set(this.row.id, reason);
    }
    clearInterval(this.timer);
    this.socket?.destroy();
    this.proc?.kill('SIGKILL');
    this.onStop();
  }
}

const cameras = new Map<number, Camera>();
const problems = new Map<number, string>();
/** Why the last attempt to show this printer's camera failed, if it did. */
export const cameraProblem = (id: number) => problems.get(id) ?? null;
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
  problems.delete(id);
  stoppedAt.delete(id);
}
