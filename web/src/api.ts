import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

export async function api<T = any>(path: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch('/api' + path, opts);
  const body = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (res.status === 401 && !path.startsWith('/auth/')) {
    window.dispatchEvent(new Event('pd-unauthorized'));
    throw new Error('Not signed in');
  }
  if (!res.ok) throw new Error(body?.error || `Request failed (${res.status})`);
  return body;
}
const json = (method: string) => (path: string, body?: any) =>
  api(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
export const post = json('POST');
export const put = json('PUT');
export const del = (path: string) => api(path, { method: 'DELETE' });

// ----- Toasts -----
type Toast = { id: number; text: string; kind: 'error' | 'ok'; action?: { label: string; run: () => void } };
let toasts: Toast[] = [];
const toastSubs = new Set<() => void>();
export function notify(text: string, kind: Toast['kind'] = 'ok', action?: Toast['action']) {
  const t: Toast = { id: Date.now() + Math.random(), text, kind, action };
  toasts = [...toasts, t];
  toastSubs.forEach((f) => f());
  setTimeout(() => dismiss(t), action ? 8000 : kind === 'error' ? 6000 : 3000);
}
export function dismiss(t: Toast) {
  toasts = toasts.filter((x) => x !== t);
  toastSubs.forEach((f) => f());
}
export const useToasts = () => useSyncExternalStore((cb) => (toastSubs.add(cb), () => toastSubs.delete(cb)), () => toasts);
/** Runs an action and shows any error as a toast. Returns true on success. */
export async function attempt(fn: () => Promise<any>, okText?: string) {
  try {
    await fn();
    if (okText) notify(okText);
    return true;
  } catch (e: any) {
    notify(e.message, 'error');
    return false;
  }
}

// ----- Data loading -----
export function useData<T = any>(path: string | null, initial: T): { data: T; reload: () => void; loaded: boolean } {
  const [data, setData] = useState<T>(initial);
  const [loaded, setLoaded] = useState(false);
  const reload = useCallback(() => {
    if (!path) return;
    api<T>(path).then((d) => (setData(d), setLoaded(true))).catch((e) => e.message !== 'Not signed in' && notify(e.message, 'error'));
  }, [path]);
  useEffect(reload, [reload]);
  return { data, reload, loaded };
}

/** State that is remembered in the browser: for good, or with sessionStorage until the tab is closed. */
export function useStored<T extends object>(key: string, initial: T, store: Storage = localStorage): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try { return { ...initial, ...JSON.parse(store.getItem(key) ?? '{}') }; } catch { return initial; }
  });
  return [value, (v) => { setValue(v); try { store.setItem(key, JSON.stringify(v)); } catch { /* full or blocked: only remembered on this page */ } }];
}

// ----- Live printer state -----
export interface Tray { ams_id: number; tray_id: number; type: string; color: string; name: string; remain: number; uuid: string; weight: number; nozzle?: number }
export interface PState {
  id: number; online: boolean; error: string | null; gcode_state: string; percent: number; remaining_min: number;
  layer: number; total_layers: number; nozzle: number; nozzle_target: number; bed: number; bed_target: number;
  chamber: number | null; job_name: string; speed_level: number; light: boolean; problems: { code: string; text: string; severe: boolean }[];
  ams: { id: number; humidity: string; temp: string; trays: Tray[] }[]; external: Tray | null; tray_now: number;
}
let states: Record<number, PState> = {};
const stateSubs = new Set<() => void>();
let source: EventSource | null = null;
function connect() {
  if (source) return;
  source = new EventSource('/api/events');
  source.onmessage = (e) => {
    const next = { ...states };
    for (const s of JSON.parse(e.data) as PState[]) next[s.id] = s;
    states = next;
    stateSubs.forEach((f) => f());
  };
}
export function usePrinterStates() {
  return useSyncExternalStore((cb) => {
    stateSubs.add(cb);
    connect();
    return () => stateSubs.delete(cb);
  }, () => states);
}
export const isActive = (s?: PState) => !!s && ['RUNNING', 'PREPARE', 'SLICING', 'PAUSE'].includes(s.gcode_state);
export const STATE_LABEL: Record<string, string> = {
  RUNNING: 'Printing', PREPARE: 'Preparing', SLICING: 'Preparing', PAUSE: 'Paused', FINISH: 'Finished',
  FAILED: 'Stopped', IDLE: 'Idle', OFFLINE: 'Offline', UNKNOWN: 'Connected',
};

// ----- Formatting -----
let currency = 'SEK';
export const setCurrency = (c: string) => (currency = c || 'SEK');
export function money(v: number | null | undefined) {
  const n = Number(v) || 0;
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
}
export function dur(seconds: number) {
  const m = Math.round((Number(seconds) || 0) / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}
export const grams = (g: number) => ((Number(g) || 0) >= 1000 ? `${(g / 1000).toFixed(2)} kg` : `${Math.round(Number(g) || 0)} g`);
export const day = (iso?: string | null) => (iso ? new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z').toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
export const dayTime = (iso?: string | null) =>
  iso ? new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z').toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
export const bytes = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
// An AMS has four slots, the H3C's AMS 3H (unit 32) has nine, and an AMS HT (from 128) has one. The server numbers slots the same way in server/models.ts.
export const amsName = (id: number) => (id === 32 ? 'AMS 3H' : id >= 128 ? `AMS HT ${String.fromCharCode(65 + id - 128)}` : `AMS ${String.fromCharCode(65 + id)}`);
export const slotName = (ams_id: number | null, tray_id: number | null) =>
  (ams_id == null ? '' : ams_id === 255 ? 'External spool' : ams_id === 32 ? `Slot ${(tray_id ?? 0) + 1}` : ams_id >= 128 ? amsName(ams_id) : `${amsName(ams_id)}${(tray_id ?? 0) + 1}`);
export const trayIndex = (t: Tray) => (t.ams_id === 255 ? 254 : t.ams_id === 32 ? 28 + t.tray_id : t.ams_id >= 128 ? t.ams_id : t.ams_id * 4 + t.tray_id);
