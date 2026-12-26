import yauzl from 'yauzl';

export interface PlateFilament { id: number; type: string; color: string; used_g: number }
export interface Plate { index: number; prediction_s: number; weight_g: number; filaments: PlateFilament[] }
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

/** Reads Bambu Studio / OrcaSlicer 3MF metadata: plates, estimates, filaments and a thumbnail. */
export async function parse3mf(file: string): Promise<ThreeMfInfo> {
  const { names, data } = await readEntries(
    file,
    (n) => n === 'Metadata/slice_info.config' || /^Metadata\/plate_\d+\.png$/.test(n),
  );
  const gcodePlates = new Set(
    names.map((n) => /^Metadata\/plate_(\d+)\.gcode$/.exec(n)?.[1]).filter(Boolean).map(Number),
  );
  const plates: Plate[] = [];
  const xml = data.get('Metadata/slice_info.config')?.toString('utf8') ?? '';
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
    const index = Number(meta.index ?? plates.length + 1);
    if (gcodePlates.size && !gcodePlates.has(index)) continue;
    plates.push({ index, prediction_s: Number(meta.prediction ?? 0), weight_g: Number(meta.weight ?? 0), filaments });
  }
  for (const i of gcodePlates) if (!plates.some((p) => p.index === i)) plates.push({ index: i, prediction_s: 0, weight_g: 0, filaments: [] });
  plates.sort((a, b) => a.index - b.index);
  const thumbName = [...data.keys()].filter((n) => n.endsWith('.png')).sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
  return { plates: gcodePlates.size ? plates : [], printable: gcodePlates.size > 0, thumbnail: thumbName ? data.get(thumbName)! : null };
}
