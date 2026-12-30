import { get } from './db.ts';
import type { Plate, PlateFilament } from './threemf.ts';

/**
 * The filament picked by hand for one of a print's sliced filaments: a spool in stock, wherever it is,
 * or a printer's slot that has no spool linked to it, with what was loaded there when it was picked.
 */
export type Choice = { spool_id: number; since: string } | { printer_id: number; slot: number; type: string; color: string };
/** Choices by the sliced filament's number, which is the same on every plate of a file. */
export type Choices = Record<string, Choice>;

const fail = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

export const platesOf = (file: any): Plate[] => JSON.parse(file?.plates || '[]');

/** The filaments several plates use together, with their grams added up. */
export function mergeFilaments(plates: Plate[]): PlateFilament[] {
  const out = new Map<number, PlateFilament>();
  for (const f of plates.flatMap((p) => p.filaments)) out.set(f.id, { ...f, used_g: (out.get(f.id)?.used_g ?? 0) + f.used_g });
  return [...out.values()].sort((a, b) => a.id - b.id);
}

/** The plates asked for, in the file's order and each once. Refuses a plate the file does not have. */
export function pickPlates(file: any, wanted: unknown): number[] {
  const known = platesOf(file).map((p) => p.index);
  const list = (Array.isArray(wanted) ? wanted : [wanted]).map(Number);
  const wrong = list.find((n) => !known.includes(n));
  if (wrong !== undefined) throw fail(`This file has no plate ${wrong}`);
  if (!list.length) throw fail('Choose at least one plate');
  return known.filter((n) => list.includes(n));
}

/** A print's name: the file's name, and the plate when the file has several. */
export function printName(file: any, plate: number, base?: string): string {
  const name = (base || file.name.replace(/(\.gcode)?\.3mf$/i, '')).replace(/ \(plate \d+\)$/, '');
  return platesOf(file).length > 1 ? `${name} (plate ${plate})` : name;
}

/** Keeps the valid choices for the filaments a plate uses, as they are stored on a job. Null means "choose automatically". */
export function cleanChoices(input: any, filaments: PlateFilament[]): string | null {
  const out: Choices = {};
  for (const f of filaments) {
    const c = input?.[f.id];
    if (!c) continue;
    if (c.spool_id) {
      const spool = get('SELECT id, created_at FROM spools WHERE id = ?', Number(c.spool_id));
      // The time the spool was added goes along, since the number of a deleted spool can be given to a new one.
      if (spool) out[f.id] = { spool_id: spool.id, since: String(c.since ?? spool.created_at) };
    } else if (c.printer_id && Number.isInteger(Number(c.slot)) && Number(c.slot) >= 0 && c.type) {
      out[f.id] = { printer_id: Number(c.printer_id), slot: Number(c.slot), type: String(c.type).slice(0, 40), color: /^#[0-9a-f]{6}$/i.test(c.color) ? c.color : '' };
    }
  }
  return Object.keys(out).length ? JSON.stringify(out) : null;
}
