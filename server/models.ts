// What differs between printer models: which files they can print and how their filament slots are numbered.

/** The code slicers write in a sliced file for the printer it was made for. */
const MODEL_CODES: Record<string, string> = {
  'BL-P001': 'X1C', 'BL-P002': 'X1', C13: 'X1E', C11: 'P1P', C12: 'P1S', N7: 'P2S', N2S: 'A1', N1: 'A1 mini',
  O1D: 'H2D', O1E: 'H2D Pro', O2D: 'H2D Pro', O1S: 'H2S', O1C: 'H2C', O1C2: 'H2C', N6: 'X2D', N9: 'A2L', N10: 'H3C', N11: 'P3C',
};
/** These share their size and toolhead, and Bambu Studio itself slices for a P1S with X1C presets. */
const ALIKE = ['P1P', 'P1S', 'X1', 'X1C', 'X1E'];

/** The model a file was sliced for, from the slicer's code or the name of its printer profile. Empty when neither says. */
export function slicedModel(code?: string, profile?: string): string {
  const name = (profile ?? '').replace(/^Bambu Lab /i, '').trim();
  return MODEL_CODES[code ?? ''] ?? (name === 'X1 Carbon' ? 'X1C' : name);
}

/** Whether a file sliced for one model can be printed on another. A file that does not say is given the benefit of the doubt. */
export const canPrint = (slicedFor: string | undefined, model: string) =>
  !slicedFor || slicedFor.toLowerCase() === model.toLowerCase() || (ALIKE.includes(slicedFor) && ALIKE.includes(model));

// ---------- Filament slots ----------
// An AMS has four slots, numbered 0-15 over four units. The H3C's AMS 3H is unit 32 with nine slots, numbered 28-36.
// An AMS HT holds one spool and its slot has the number of the unit, from 128. The external spool is 254.
export const AMS_3H = 32;
const FIRST_3H_SLOT = 28;
const SLOTS_3H = 9;
export const EXTERNAL = 255;

export interface Slot { ams_id: number; tray_id: number }

export const slotIndex = (t: Slot) =>
  t.ams_id === EXTERNAL ? 254 : t.ams_id === AMS_3H ? FIRST_3H_SLOT + t.tray_id : t.ams_id >= 128 ? t.ams_id : t.ams_id * 4 + t.tray_id;

/** The slot with this number, or null when it is not one. */
export function slotAt(n: number): Slot | null {
  if (!Number.isInteger(n) || n < 0 || n >= 255) return null;
  if (n === 254) return { ams_id: EXTERNAL, tray_id: 254 };
  if (n >= 128) return { ams_id: n, tray_id: 0 };
  if (n >= FIRST_3H_SLOT && n < FIRST_3H_SLOT + SLOTS_3H) return { ams_id: AMS_3H, tray_id: n - FIRST_3H_SLOT };
  return n < 16 ? { ams_id: Math.floor(n / 4), tray_id: n % 4 } : null;
}

export const slotName = (t: Slot) =>
  t.ams_id === EXTERNAL ? 'the external spool' : t.ams_id === AMS_3H ? `slot ${t.tray_id + 1}`
    : t.ams_id >= 128 ? `AMS HT ${String.fromCharCode(65 + t.ams_id - 128)}` : `AMS ${String.fromCharCode(65 + t.ams_id)}${t.tray_id + 1}`;
