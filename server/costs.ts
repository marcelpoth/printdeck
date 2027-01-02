import { all, get, getSetting } from './db.ts';
import { platesOf } from './plates.ts';
import { printsFor, setLabel, setLines, setParts, stem } from './projects.ts';
import type { Plate } from './threemf.ts';
import { canPrint } from './models.ts';

const fail = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

/** What printing these plates is expected to cost, from the slicer's figures. Without a chosen printer, each plate counts for the first printer it was sliced for. */
export function estimate(prints: { plate: Plate; count: number }[], printerId?: any) {
  const chosen = get('SELECT * FROM printers WHERE id = ?', printerId);
  const enabled = chosen ? [] : all('SELECT * FROM printers WHERE enabled = 1 ORDER BY id');
  const printerFor = (plate?: Plate) => chosen ?? enabled.find((p) => canPrint(plate?.printer, p.model)) ?? enabled[0];
  const byPrinter = (rate: (p: any) => number) => prints.reduce((a, { plate, count }) => { const p = printerFor(plate); return a + (p ? (rate(p) * plate.prediction_s * count) / 3600 : 0); }, 0);
  const perGram = (type: string) =>
    get('SELECT SUM(price) / SUM(initial_g) v FROM spools WHERE price > 0 AND initial_g > 0 AND upper(material) = upper(?)', type)?.v ??
    get('SELECT SUM(price) / SUM(initial_g) v FROM spools WHERE price > 0 AND initial_g > 0')?.v ?? 0;
  // The same number can mean another filament in another file, so they are told apart by material and colour.
  const filaments = new Map<string, { type: string; color: string; grams: number; cost: number }>();
  for (const { plate, count } of prints) {
    for (const f of plate.filaments) {
      const key = `${f.type}|${f.color}`;
      const row = filaments.get(key) ?? { type: f.type, color: f.color, grams: 0, cost: 0 };
      row.grams += f.used_g * count;
      row.cost += f.used_g * count * perGram(f.type);
      filaments.set(key, row);
    }
  }
  const list = [...filaments.values()];
  const hours = prints.reduce((a, p) => a + p.plate.prediction_s * p.count, 0) / 3600;
  return {
    printer_name: [...new Set(prints.map((p) => printerFor(p.plate)?.name).filter(Boolean))].join(', ') || null, hours, grams: list.reduce((a, f) => a + f.grams, 0), filaments: list,
    filament: list.reduce((a, f) => a + f.cost, 0),
    energy: byPrinter((p) => p.power_watts / 1000) * Number(getSetting('kwh_price') || 0),
    machine: byPrinter((p) => p.hourly_rate),
  };
}

/** The expected cost of this many complete products, bought parts included. */
export function estimateSet(set: any, copies = 1, printerId?: any) {
  const prints = setLines(set).flatMap((l) => (l.data ? [{ plate: l.data, count: printsFor(l, copies) }] : []));
  const e = estimate(prints, printerId);
  const parts = setParts(set.id).reduce((a, p) => a + p.qty * p.price, 0) * copies;
  return { ...e, parts, prints: prints.reduce((a, p) => a + p.count, 0), cost: e.filament + e.energy + e.machine + parts };
}

/** What a complete product has really cost: every print of its finished builds, failed ones too, and the bought parts. Null before the first. */
export function realCost(setId: number): { each: number; made: number } | null {
  const builds = all("SELECT b.*, (SELECT COALESCE(SUM(total_cost), 0) FROM jobs j WHERE j.build_id = b.id) printing FROM builds b WHERE b.set_id = ? AND b.status != 'active' AND b.made > 0", setId)
    // Plates that were printed before the build have no known cost.
    .filter((b) => !JSON.parse(b.items).some((i: any) => i.have > 0));
  const made = builds.reduce((a, b) => a + b.made, 0);
  if (!made) return null;
  return { made, each: builds.reduce((a, b) => a + b.printing + b.made * partsEach(b), 0) / made };
}
/** The bought parts in one complete product of a build, at the price when it began. */
export const partsEach = (build: any) => JSON.parse(build.parts).reduce((a: number, p: any) => a + p.qty * p.price, 0);

/** Price for complete products, or for a sliced file: filament, electricity, machine time, bought parts and labour, plus the markup. */
export function quote(b: any) {
  const copies = Math.min(10_000, Math.max(1, Math.round(Number(b.copies) || 1)));
  let e: ReturnType<typeof estimate> & { parts?: number };
  let what: { set_id: number | null; file_id: number | null; plate: number | null; name: string; list_price: number | null };
  if (b.set_id) {
    const set = get('SELECT * FROM sets WHERE id = ?', b.set_id);
    if (!set) throw fail('Choose a project');
    const problem = setProblem(set);
    if (problem) throw fail(problem);
    e = estimateSet(set, copies, b.printer_id);
    what = { set_id: set.id, file_id: null, plate: null, name: setLabel(set), list_price: set.price };
  } else {
    const file = get('SELECT * FROM files WHERE id = ?', b.file_id);
    if (!file?.printable) throw fail('Choose a sliced file');
    // One plate, or all of them: a file with several plates makes one product.
    const plates = platesOf(file).filter((p) => !Number(b.plate) || p.index === Number(b.plate));
    if (!plates.length) throw fail('The file has no plate data');
    e = estimate(plates.map((plate) => ({ plate, count: copies })), b.printer_id);
    what = { set_id: null, file_id: file.id, plate: Number(b.plate) || null, name: stem(file.name), list_price: null };
  }
  const labour = (Math.max(0, Number(b.labour_min) || 0) / 60) * Number(getSetting('labour_rate') || 0);
  const markup = b.markup_pct === undefined || b.markup_pct === '' ? Number(getSetting('markup_pct') || 0) : Number(b.markup_pct);
  const parts = e.parts ?? 0;
  const cost = e.filament + e.energy + e.machine + parts + labour;
  const price = cost * (1 + markup / 100);
  return { ...e, ...what, copies, parts, labour, cost, markup_pct: markup, price, unit_price: price / copies };
}

/** Why a set cannot be printed as it is now, or null. */
export function setProblem(set: any): string | null {
  const lines = setLines(set);
  if (!lines.length) return `“${setLabel(set)}” has no sliced plates yet. Add a sliced .gcode.3mf file to the project, or choose the plates it needs.`;
  return lines.find((l) => l.problem)?.problem ?? null;
}
