import { useEffect, useState } from 'react';
import { api, attempt, dayTime, grams, money, post, slotName } from '../api';
import { Badge, Bar, Empty, Ring, Status } from '../ui';

/** Spools chosen in the list for label printing; read once by the labels page. */
export const labelPick: { ids: number[] | null } = { ids: null };

const PREFS = 'printdeck.spools';
const loadPrefs = () => { try { return JSON.parse(localStorage.getItem(PREFS) || '{}'); } catch { return {}; } };

const SORTS: [string, string, (a: any, b: any) => number][] = [
  ['name', 'Name', (a, b) => title(a).localeCompare(title(b))],
  ['least', 'Least left first', (a, b) => a.remaining_g - b.remaining_g],
  ['most', 'Most left first', (a, b) => b.remaining_g - a.remaining_g],
  ['used', 'Last used', (a, b) => String(b.last_used ?? '').localeCompare(String(a.last_used ?? ''))],
  ['new', 'Newest', (a, b) => b.id - a.id],
  ['kg', 'Price per kg', (a, b) => perKg(a) - perKg(b)],
];
const GROUPS: [string, string][] = [['material', 'Material'], ['brand', 'Brand'], ['location', 'Location'], ['', 'No grouping']];

const title = (s: any) => [s.brand, s.name].filter(Boolean).join(' ') || s.material;
const perKg = (s: any) => (s.initial_g ? (s.price / s.initial_g) * 1000 : 0);
/** Days until the spool is empty at the pace of the last 30 days. */
export const daysLeft = (s: any) => (s.used_30d > 0 && s.remaining_g > 0 ? Math.round(s.remaining_g / (s.used_30d / 30)) : null);

export function SpoolList({ spools, drying, showArchived, q, onOpen, reload }: { spools: any[]; drying: any[]; showArchived: boolean; q: string; onOpen: (s: any) => void; reload: () => void }) {
  const [prefs, setPrefs] = useState<any>(() => ({ sort: 'name', group: 'material', ...loadPrefs() }));
  const [material, setMaterial] = useState('');
  const [only, setOnly] = useState('');
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [moving, setMoving] = useState<string | null>(null);
  const set = (p: any) => { const next = { ...prefs, ...p }; setPrefs(next); localStorage.setItem(PREFS, JSON.stringify(next)); };
  const dryDue = new Set(drying.filter((d) => d.dry_due).map((d) => d.id));

  const base = spools.filter((s) => showArchived || !s.archived);
  const materials = [...new Set(base.map((s) => s.material))].sort();
  const tests: Record<string, (s: any) => boolean> = {
    low: (s) => !s.archived && s.remaining_g <= s.low_g,
    loaded: (s) => s.printer_id != null,
    shelf: (s) => s.printer_id == null && !s.archived,
    dry: (s) => dryDue.has(s.id),
    unused: (s) => !s.last_used && !s.archived,
  };
  const count = (k: string) => base.filter(tests[k]).length;
  const sorter = (SORTS.find(([k]) => k === prefs.sort) ?? SORTS[0])[2];
  const shown = base
    .filter((s) => (!material || s.material === material) && (!only || tests[only](s)))
    .filter((s) => [s.brand, s.material, s.name, s.color_name, s.location, s.notes, '#' + s.id].join(' ').toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => sorter(a, b) || a.id - b.id);

  // Forget picked spools that are filtered away, so a bulk action never touches rows you cannot see.
  const visible = new Set(shown.map((s) => s.id));
  const chosen = [...picked].filter((id) => visible.has(id));
  useEffect(() => { if (chosen.length !== picked.size) setPicked(new Set(chosen)); });

  const groups = new Map<string, any[]>();
  for (const s of shown) {
    const key = prefs.group ? String(s[prefs.group] || (prefs.group === 'location' ? 'No location' : 'Unknown')) : '';
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  const keys = [...groups.keys()].sort((a, b) => a.localeCompare(b));

  const toggle = (ids: number[], on: boolean) => { const next = new Set(picked); for (const id of ids) on ? next.add(id) : next.delete(id); setPicked(next); };
  const bulk = (body: any, text: string) => attempt(() => post('/spools/bulk', { ids: chosen, ...body }).then(reload), text).then((ok) => { if (ok) { setPicked(new Set()); setMoving(null); } });
  const n = chosen.length;
  const plural = n === 1 ? 'spool' : 'spools';
  const allArchived = n > 0 && chosen.every((id) => spools.find((s) => s.id === id)?.archived);
  const chip = (k: string, label: string) => {
    const c = k ? count(k) : base.length;
    if (k && !c && only !== k) return null;
    return <button key={k} type="button" className={'filter' + (only === k ? ' active' : '')} aria-pressed={only === k} onClick={() => setOnly(only === k ? '' : k)}>{label} <small>{c}</small></button>;
  };

  return (
    <>
      <div className="spool-tools no-print">
        <div className="filters">
          {chip('', 'All')}{chip('low', 'Low')}{chip('loaded', 'In a printer')}{chip('shelf', 'On the shelf')}{chip('dry', 'To dry')}{chip('unused', 'Never used')}
        </div>
        <span className="spacer" />
        <select value={material} onChange={(e) => setMaterial(e.target.value)} aria-label="Material">
          <option value="">All materials</option>
          {materials.map((m) => <option key={m}>{m}</option>)}
        </select>
        <select value={prefs.group} onChange={(e) => set({ group: e.target.value })} aria-label="Group by">
          {GROUPS.map(([k, l]) => <option key={k} value={k}>{k ? `Group: ${l}` : l}</option>)}
        </select>
        <select value={prefs.sort} onChange={(e) => set({ sort: e.target.value })} aria-label="Sort by">
          {SORTS.map(([k, l]) => <option key={k} value={k}>Sort: {l}</option>)}
        </select>
      </div>
      {n > 0 && (
        <div className="bulkbar no-print" role="region" aria-label="Actions for chosen spools">
          <b>{n} {plural} chosen</b>
          {moving === null ? (
            <>
              <button className="small" onClick={() => setMoving('')}>Move to…</button>
              <button className="small" onClick={() => bulk({ action: 'dried' }, `${n} ${plural} marked as dried today.`)}>Dried today</button>
              <button className="small" onClick={() => { labelPick.ids = chosen; location.hash = '#/filament/labels'; }}>Print labels</button>
              <button className="small" onClick={() => bulk({ action: allArchived ? 'unarchive' : 'archive' }, allArchived ? `${n} ${plural} brought back.` : `${n} ${plural} archived.`)}>{allArchived ? 'Bring back' : 'Archive'}</button>
              <button className="small danger" onClick={() => { if (confirm(`Delete ${n} ${plural}? Prints that used them keep their figures but lose the link to the spool.`)) bulk({ action: 'delete' }, `${n} ${plural} deleted.`); }}>Delete</button>
              <span className="spacer" />
              <button className="small ghost" onClick={() => setPicked(new Set())}>Clear</button>
            </>
          ) : (
            <form className="row" onSubmit={(e) => { e.preventDefault(); bulk({ action: 'location', location: moving }, moving.trim() ? `${n} ${plural} moved to ${moving.trim()}.` : `Location removed from ${n} ${plural}.`); }}>
              <input autoFocus value={moving} onChange={(e) => setMoving(e.target.value)} placeholder="Storage location, e.g. Dry box 2" aria-label="Storage location" list="spool-locations" />
              <datalist id="spool-locations">{[...new Set(spools.map((s) => s.location).filter(Boolean))].map((l) => <option key={l} value={l} />)}</datalist>
              <button className="small primary">Move</button>
              <button type="button" className="small ghost" onClick={() => setMoving(null)}>Cancel</button>
            </form>
          )}
        </div>
      )}
      {!shown.length ? <Empty>No spools match. <button className="small" onClick={() => { setOnly(''); setMaterial(''); }}>Show all</button></Empty> : (
        <div className="table-wrap">
          <table className="spools cards">
            <thead><tr>
              <th className="check"><input type="checkbox" aria-label="Choose all shown spools" checked={n === shown.length} ref={(el) => { if (el) el.indeterminate = n > 0 && n < shown.length; }} onChange={(e) => toggle(shown.map((s) => s.id), e.target.checked)} /></th>
              <th>Spool</th>{prefs.group !== 'material' && <th>Material</th>}<th>Remaining</th><th className="num">Price</th><th className="num">Per kg</th><th>Last used</th><th>Loaded in</th>{prefs.group !== 'location' && <th>Location</th>}
            </tr></thead>
            {keys.map((key) => {
              const rows = groups.get(key)!;
              const live = rows.filter((s) => !s.archived);
              const ids = rows.map((s) => s.id);
              const got = ids.filter((id) => picked.has(id)).length;
              return (
                <tbody key={key}>
                  {prefs.group && (
                    <tr className="group-row"><th className="check"><input type="checkbox" aria-label={`Choose all in ${key}`} checked={got === ids.length} ref={(el) => { if (el) el.indeterminate = got > 0 && got < ids.length; }} onChange={(e) => toggle(ids, e.target.checked)} /></th>
                      <th colSpan={8}>{key} <small className="muted">· {rows.length} {rows.length === 1 ? 'spool' : 'spools'} · {grams(live.reduce((a, s) => a + s.remaining_g, 0))} left</small></th></tr>
                  )}
                  {rows.map((s) => {
                    const pct = s.initial_g ? (s.remaining_g / s.initial_g) * 100 : 0;
                    const low = s.remaining_g <= s.low_g;
                    const left = daysLeft(s);
                    return (
                      <tr key={s.id} className={'click' + (s.archived ? ' faded' : '') + (picked.has(s.id) ? ' picked' : '')} onClick={() => onOpen(s)}>
                        <td className="check" onClick={(e) => e.stopPropagation()}><input type="checkbox" aria-label={`Choose ${title(s)} ${s.color_name ?? ''}`} checked={picked.has(s.id)} onChange={(e) => toggle([s.id], e.target.checked)} /></td>
                        <td className="wide"><div className="spool-cell"><Ring value={pct} size={32} stroke={6} color={s.color_hex || '#888888'} /><div><b>{title(s)}</b>{s.rfid_uuid && <> <Badge kind="info">RFID</Badge></>}{s.archived ? <> <Badge>Archived</Badge></> : null}<br /><small className="muted">{s.color_name || s.color_hex} · #{s.id}</small></div></div></td>
                        {prefs.group !== 'material' && <td data-label="Material">{s.material}</td>}
                        <td className="wide" style={{ minWidth: 152 }}><Bar value={pct} kind={low ? 'bad' : ''} /><small>{grams(s.remaining_g)} of {grams(s.initial_g)} {low && !s.archived && <Badge kind="bad">Low</Badge>}{dryDue.has(s.id) && <Badge kind="warn">Dry before use</Badge>}</small></td>
                        <td className="num" data-label="Price">{money(s.price)}</td>
                        <td className="num" data-label="Per kg">{s.initial_g ? money(perKg(s)) : ''}</td>
                        <td data-label="Last used">{s.last_used ? <>{dayTime(s.last_used).split(',').slice(0, 1).join('')}{left != null && left <= 60 && !s.archived && <><br /><small className="muted">about {left} {left === 1 ? 'day' : 'days'} left</small></>}</> : <span className="muted">Never</span>}</td>
                        <td data-label="Loaded in">{s.printer_id ? `${s.printer_name} · ${slotName(s.ams_id, s.tray_id)}` : <span className="muted">–</span>}</td>
                        {prefs.group !== 'location' && <td data-label="Location">{s.location}</td>}
                      </tr>
                    );
                  })}
                </tbody>
              );
            })}
          </table>
        </div>
      )}
    </>
  );
}

/** What a spool has been used for, shown when it is opened. */
export function SpoolHistory({ spool, onDuplicate }: { spool: any; onDuplicate: () => void }) {
  const [h, setH] = useState<any>(null);
  useEffect(() => { api(`/spools/${spool.id}/history`).then(setH).catch(() => setH({ jobs: [], prints: 0, grams: 0, cost: 0 })); }, [spool.id]);
  const left = daysLeft(spool);
  return (
    <div className="subpanel">
      <h4>Use</h4>
      {!h ? <p className="muted">Loading…</p> : (
        <>
          <dl className="facts">
            <dt>Prints</dt><dd>{h.prints}{h.failed ? ` (${h.failed} failed)` : ''}</dd>
            <dt>Filament used</dt><dd>{grams(h.grams)} · {money(h.cost)}</dd>
            <dt>Last 30 days</dt><dd>{grams(spool.used_30d || 0)}{left != null ? ` · empty in about ${left} ${left === 1 ? 'day' : 'days'} at this pace` : ''}</dd>
            {Math.abs(h.unaccounted) >= 5 && <><dt>Not from prints</dt><dd>{grams(Math.abs(h.unaccounted))} {h.unaccounted > 0 ? 'less' : 'more'} on the spool than the prints explain <small className="muted">(weighing, manual changes, purging)</small></dd></>}
          </dl>
          {h.jobs.length > 0 && (
            <ul className="list">
              {h.jobs.map((j: any) => (
                <li key={j.id}><span className="grow"><a href={`#/prints/job/${j.id}`}>{j.name}</a> <small className="muted">· {j.finished_at || j.started_at ? dayTime(j.finished_at || j.started_at) : 'waiting'}{j.printer_name ? ` · ${j.printer_name}` : ''}</small></span><Status value={j.status} /><span className="num">{grams(j.grams)}</span></li>
              ))}
            </ul>
          )}
          {h.prints > h.jobs.length && <p className="muted">Showing the latest {h.jobs.length} of {h.prints} prints.</p>}
        </>
      )}
      <button type="button" className="small" onClick={onDuplicate}>Add another spool like this</button>
    </div>
  );
}
