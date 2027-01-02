import yauzl from 'yauzl';
import { slicedModel } from './models.ts';

export interface PlateFilament { id: number; type: string; color: string; used_g: number }
/** `printer` is the model it was sliced for, empty when the file does not say, and `nozzle` the nozzle size when all tools use the same. */
export interface Plate { index: number; prediction_s: number; weight_g: number; filaments: PlateFilament[]; printer?: string; nozzle?: number }
export interface ThreeMfInfo { plates: Plate[]; printable: boolean; thumbnail: Buffer | null }

function readEntries(file: string, want: (name: string) => boolean): Promise<{ names: string[]; data: Map<string, Buffer> }> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err);
      const names: string[] = [];
      const data = new Map<string, Buffer>();
      zip.on('error', reject);
      zip.on('end', () => resolve({ names, data }));
      zip.on('entry', (entry) => {
        names.push(entry.fileName);
        if (!want(entry.fileName) || entry.uncompressedSize > 20 * 1024 * 1024) return zip.readEntry();
        zip.openReadStream(entry, (e, stream) => {
          if (e || !stream) return reject(e);
          const chunks: Buffer[] = [];
          stream.on('data', (c) => chunks.push(c));
          stream.on('error', reject);
          stream.on('end', () => {
            data.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

const attr = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];

/** The size in a list of nozzle sizes, if they are all the same. */
const oneSize = (sizes?: unknown[]) => (sizes?.length && new Set(sizes.map(Number)).size === 1 && Number(sizes[0])) || undefined;

/** Parses Metadata/slice_info.config: one entry per sliced plate. */
export function parseSliceInfo(xml: string): Plate[] {
  const plates: Plate[] = [];
  for (const m of xml.matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
    const body = m[1];
    const meta: Record<string, string> = {};
    for (const t of body.matchAll(/<metadata\b[^>]*>/g)) {
      const k = attr(t[0], 'key');
      if (k) meta[k] = attr(t[0], 'value') ?? '';
    }
    const filaments: PlateFilament[] = [];
    for (const t of body.matchAll(/<filament\b[^>]*>/g)) {
      filaments.push({
        id: Number(attr(t[0], 'id') ?? filaments.length + 1),
        type: attr(t[0], 'type') ?? '',
        color: attr(t[0], 'color') ?? '',
        used_g: Number(attr(t[0], 'used_g') ?? 0),
      });
    }
    plates.push({ index: Number(meta.index ?? plates.length + 1), prediction_s: Number(meta.prediction ?? 0), weight_g: Number(meta.weight ?? 0), filaments, printer: slicedModel(meta.printer_model_id), nozzle: oneSize(meta.nozzle_diameters?.split(',')) });
  }
  return plates;
}

/** Reads Bambu Studio / OrcaSlicer 3MF metadata: plates, estimates, filaments and a thumbnail (of `thumbPlate` if given). */
export async function parse3mf(file: string, thumbPlate?: number): Promise<ThreeMfInfo> {
  const { names, data } = await readEntries(
    file,
    (n) => n === 'Metadata/slice_info.config' || n === 'Metadata/project_settings.config' || /^Metadata\/plate_\d+\.png$/.test(n),
  );
  const gcodePlates = new Set(
    names.map((n) => /^Metadata\/plate_(\d+)\.gcode$/.exec(n)?.[1]).filter(Boolean).map(Number),
  );
  const xml = data.get('Metadata/slice_info.config')?.toString('utf8') ?? '';
  const plates = parseSliceInfo(xml).filter((p) => !gcodePlates.size || gcodePlates.has(p.index));
  for (const i of gcodePlates) if (!plates.some((p) => p.index === i)) plates.push({ index: i, prediction_s: 0, weight_g: 0, filaments: [] });
  // The project's own settings fill in what the plates do not say.
  let settings: any = {};
  try { settings = JSON.parse(data.get('Metadata/project_settings.config')?.toString('utf8') ?? '{}'); } catch { /* not readable: do without */ }
  for (const p of plates) {
    p.printer ||= slicedModel(undefined, typeof settings.printer_model === 'string' ? settings.printer_model : '');
    p.nozzle ??= oneSize(Array.isArray(settings.nozzle_diameter) ? settings.nozzle_diameter : undefined);
  }
  plates.sort((a, b) => a.index - b.index);
  const pngs = [...data.keys()].filter((n) => n.endsWith('.png')).sort((a, b) => a.length - b.length || a.localeCompare(b));
  const thumbName = pngs.find((n) => n === `Metadata/plate_${thumbPlate}.png`) ?? pngs[0];
  return { plates: gcodePlates.size ? plates : [], printable: gcodePlates.size > 0, thumbnail: thumbName ? data.get(thumbName)! : null };
}
