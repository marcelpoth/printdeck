import { useState } from 'react';
import { useData, usePrinterStates, put, attempt, notify, grams, dur, slotName } from '../api';
import type { PState, Tray } from '../api';
import { Modal, Swatch } from '../ui';

export const trayIndex = (t: Tray) => (t.ams_id === 255 ? 254 : t.ams_id * 4 + t.tray_id);
export const traysOf = (s?: PState): Tray[] => (s ? [...s.ams.flatMap((a) => a.trays), ...(s.external ? [s.external] : [])] : []);
export const spoolLabel = (s: any) => `${[s.brand, s.material, s.name, s.color_name].filter(Boolean).join(' ')} (${grams(s.remaining_g)})`;
const base = (m: string) => String(m).toUpperCase().split(/[^A-Z0-9]/)[0];

/** The filament picked by hand per sliced filament: a spool in stock, or a printer's slot without a linked spool. */
export type Choices = Record<string, any>;

/** The filaments several plates use together, with their grams added up. */
export function mergeFilaments(plates: any[]): any[] {
  const out = new Map<number, any>();
  for (const f of plates.flatMap((p) => p.filaments)) out.set(f.id, { ...f, used_g: (out.get(f.id)?.used_g ?? 0) + f.used_g });
  return [...out.values()].sort((a, b) => a.id - b.id);
}

/** Tick the plates of a file to print, with the slicer's picture of each. */
export function PlatePicker({ file, value, onChange }: { file: any; value: number[]; onChange: (v: number[]) => void }) {
  const every = file.plates.map((p: any) => p.index);
  const all = value.length === every.length;
  return (
    <fieldset className="plate-picker">
      <legend>Plates <button type="button" className="ghost small" onClick={() => onChange(all ? [] : every)}>{all ? 'Clear all' : 'Choose all'}</button></legend>
      <div className="plate-grid">
        {file.plates.map((p: any) => (
          <label key={p.index} className={value.includes(p.index) ? 'on' : ''}>
            <img src={`/api/files/${file.id}/plates/${p.index}/thumb`} alt="" loading="lazy" onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} />
            <span><input type="checkbox" checked={value.includes(p.index)} onChange={(e) => onChange(every.filter((n: number) => (n === p.index ? e.target.checked : value.includes(n))))} /> <b>Plate {p.index}</b></span>
            <small className="muted">{dur(p.prediction_s)} · {grams(p.weight_g)}</small>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** For each sliced filament: choose automatically, or pick a spool in stock or a loaded slot. */
export function FilamentPicker({ filaments, value, onChange, printerId, copies = 1 }: { filaments: any[]; value: Choices; onChange: (v: Choices) => void; printerId?: number | null; copies?: number }) {
  const { data: spools } = useData<any[]>('/spools', []);
  const { data: printers } = useData<any[]>('/printers', []);
  const states = usePrinterStates();
  const active = spools.filter((s) => !s.archived);
  // Loaded slots that no spool is linked to can be picked as they are.
  const slots = printers.filter((p) => !printerId || p.id === printerId).flatMap((p) => traysOf(states[p.id])
    .filter((t) => t.type && !active.some((s) => s.printer_id === p.id && s.ams_id === t.ams_id && s.tray_id === t.tray_id))
    .map((t) => ({ key: `t${p.id}:${trayIndex(t)}`, printer: p, tray: t })));
  const keyOf = (c: any) => (!c ? '' : c.spool_id ? `s${c.spool_id}` : `t${c.printer_id}:${c.slot}`);
  const place = (s: any) => (s.printer_id != null ? `${printers.length > 1 ? `${s.printer_name ?? printers.find((p) => p.id === s.printer_id)?.name} ` : ''}${slotName(s.ams_id, s.tray_id)}: ` : '');
  return (
    <>
      {filaments.map((f) => {
        const c = value[f.id];
        const key = keyOf(c);
        const spool = c?.spool_id ? spools.find((s) => s.id === c.spool_id) : null;
        const material = spool?.material ?? c?.type;
        const need = f.used_g * copies;
        const same = (m: string) => base(m) === base(f.type);
        const spoolOption = (s: any) => <option key={s.id} value={`s${s.id}`}>{place(s)}{spoolLabel(s)}</option>;
        const loaded = active.filter((s) => s.printer_id != null && same(s.material));
        const loadedSlots = slots.filter((s) => same(s.tray.type));
        const shelf = active.filter((s) => s.printer_id == null && same(s.material));
        const other = active.filter((s) => !same(s.material));
        const otherSlots = slots.filter((s) => !same(s.tray.type));
        const slotOption = (s: any) => <option key={s.key} value={s.key}>{printers.length > 1 ? `${s.printer.name} ` : ''}{slotName(s.tray.ams_id, s.tray.tray_id)}: {s.tray.name || s.tray.type} (no spool linked)</option>;
        const known = !key || active.some((s) => `s${s.id}` === key) || slots.some((s) => s.key === key);
        const pick = (k: string) => {
          const next = { ...value };
          const slot = slots.find((s) => s.key === k);
          if (!k) delete next[f.id];
          else if (slot) next[f.id] = { printer_id: slot.printer.id, slot: trayIndex(slot.tray), type: slot.tray.type, color: slot.tray.color };
          else if (k.startsWith('s')) next[f.id] = { spool_id: Number(k.slice(1)) };
          onChange(next);
        };
        return (
          <div className="map-row" key={f.id}>
            <span><Swatch color={f.color} /> {f.type} · {grams(need)}</span>
            <span>→</span>
            <select value={key} onChange={(e) => pick(e.target.value)} aria-label={`Filament ${f.id}`}>
              <option value="">Automatic (closest match)</option>
              {!known && <option value={key}>{spool ? `${spoolLabel(spool)}, archived` : 'The filament chosen earlier'}</option>}
              {loaded.length + loadedSlots.length > 0 && <optgroup label="Loaded now">{loaded.map(spoolOption)}{loadedSlots.map(slotOption)}</optgroup>}
              {shelf.length > 0 && <optgroup label="In stock">{shelf.map(spoolOption)}</optgroup>}
              {other.length + otherSlots.length > 0 && <optgroup label={`Not ${f.type}`}>{other.map(spoolOption)}{otherSlots.map(slotOption)}</optgroup>}
            </select>
            {material && !same(material) ? <small className="bad-text">The file was sliced for {f.type}. {material} will be printed with {f.type} temperatures.</small>
              : spool && spool.remaining_g < need ? <small className="bad-text">Only {grams(spool.remaining_g)} left on this spool.</small>
              : spool && spool.printer_id == null ? <small className="muted">Not loaded yet. Load it and link it to its slot before the print starts.</small> : null}
          </div>
        );
      })}
    </>
  );
}

/** What a queued print will use, on its card in the queue. Opens the choice. */
export function FilamentChips({ job, spools, onClick }: { job: any; spools: any[]; onClick: () => void }) {
  if (!job.needs?.length) return null;
  return (
    <button type="button" className="ghost small filament-chips" onClick={onClick} aria-label={`Choose filament for ${job.name}`}>
      {job.needs.map((f: any) => {
        const c = job.filament_choice?.[f.id];
        const spool = c?.spool_id ? spools.find((s) => s.id === c.spool_id) : null;
        return <span key={f.id}><Swatch color={!c ? f.color : spool ? spool.color_hex : c.color} /> {!c ? f.type : spool ? [spool.brand, spool.material, spool.color_name].filter(Boolean).join(' ') : c.type ?? 'Chosen spool'}</span>;
      })}
      <span className="link">{Object.keys(job.filament_choice ?? {}).length ? 'Change' : 'Choose filament'}</span>
    </button>
  );
}

/** Choose the filament of a print that is already in the queue. */
export function FilamentModal({ job, siblings, onClose, reload }: { job: any; siblings: number; onClose: () => void; reload: () => void }) {
  const [choice, setChoice] = useState<Choices>(job.filament_choice ?? {});
  const [everywhere, setEverywhere] = useState(siblings > 0);
  const save = () => attempt(async () => {
    const r = await put(`/jobs/${job.id}/filament`, { choice, all_plates: everywhere });
    notify(r.count > 1 ? `Filament saved for ${r.count} prints.` : 'Filament saved.');
    reload();
  }).then((ok) => ok && onClose());
  return (
    <Modal title={`Filament for “${job.name}”`} onClose={onClose}>
      <FilamentPicker filaments={job.needs} value={choice} onChange={setChoice} printerId={job.printer_id} />
      {siblings > 0 && <label className="confirm"><input type="checkbox" checked={everywhere} onChange={(e) => setEverywhere(e.target.checked)} /> Also use it for the {siblings} other queued print{siblings === 1 ? '' : 's'} of this file</label>}
      <footer>
        <span className="spacer" />
        <button className="ghost" onClick={onClose}>Cancel</button>
        <button className="primary" onClick={save}>Save</button>
      </footer>
    </Modal>
  );
}
