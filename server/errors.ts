import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './db.ts';

// Readable texts for printer error codes come from Bambu Lab's public list and are cached in the data folder.
const SOURCE = 'https://e.bambulab.com/query.php?lang=en';
const CACHE = path.join(DATA_DIR, 'error-texts.json');
const MAX_AGE_MS = 30 * 86400_000;
const CANCELLED_CODE = '0300400C';

export interface Problem { code: string; text: string; severe: boolean }

let texts: { hms: Record<string, string>; error: Record<string, string> } = { hms: {}, error: {} };
let refreshing = false;

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const res = await fetch(SOURCE, { signal: AbortSignal.timeout(15_000) });
    const data = ((await res.json()) as any)?.data;
    const toMap = (list: any[]) => Object.fromEntries((list ?? []).filter((e) => e.ecode && e.intro).map((e) => [String(e.ecode).toUpperCase(), String(e.intro)]));
    const next = { hms: toMap(data?.device_hms?.en), error: toMap(data?.device_error?.en) };
    if (!Object.keys(next.hms).length) throw new Error('empty list');
    texts = next;
    fs.writeFileSync(CACHE, JSON.stringify(next));
  } catch (e: any) {
    console.warn(`Could not download printer error texts (${e.message}). Error codes are shown without a description until it works.`);
  } finally {
    refreshing = false;
  }
}

export function loadErrorTexts() {
  try {
    texts = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
    if (Date.now() - fs.statSync(CACHE).mtimeMs > MAX_AGE_MS) refresh();
  } catch {
    refresh();
  }
}

const hex8 = (n: number) => (Number(n) >>> 0).toString(16).toUpperCase().padStart(8, '0');
const dashed = (s: string) => s.match(/.{4}/g)!.join('_');

/** Whether the printer says the print was cancelled by a person rather than failing. */
export const wasCancelled = (raw: any) => !!raw.print_error && hex8(raw.print_error) === CANCELLED_CODE;

/** The problems a printer is reporting, most serious first, from its health messages and print error code. */
export function problemsOf(raw: any): Problem[] {
  const out: Problem[] = [];
  for (const h of Array.isArray(raw.hms) ? raw.hms : []) {
    if (!h?.attr || !h?.code) continue;
    const key = hex8(h.attr) + hex8(h.code);
    const level = Number(h.code) >>> 16; // 1 fatal, 2 serious, 3 common, 4 information
    out.push({ code: 'HMS_' + dashed(key), text: texts.hms[key] ?? '', severe: level >= 1 && level <= 2 });
  }
  if (raw.print_error) {
    const key = hex8(raw.print_error);
    const text = texts.error[key] ?? '';
    if (!out.some((p) => p.text && p.text === text)) out.push({ code: dashed(key), text, severe: key !== CANCELLED_CODE });
  }
  // Codes without a known description add nothing next to ones that have it.
  const known = out.filter((p) => p.text);
  return (known.length ? known : out).sort((a, b) => Number(b.severe) - Number(a.severe));
}

export const problemText = (p: Problem) => (p.text ? `${p.text} (${p.code})` : `Error code ${p.code}`);
