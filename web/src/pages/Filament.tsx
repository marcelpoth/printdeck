import { useState } from 'react';
import { useData, post, put, del, money, grams, slotName, notify } from '../api';
import { Badge, Bar, Empty, FormModal, PageHead, Ring, Swatch, Tabs } from '../ui';
import type { Field } from '../ui';
import { Labels, Prices, SpoolSheet } from './FilamentExtras';
import { SpoolCare, SwatchWall } from './More';

const MATERIALS = ['PLA', 'PLA-CF', 'PETG', 'PETG-CF', 'ABS', 'ASA', 'TPU', 'PA', 'PA-CF', 'PC', 'PVA', 'Support', 'Other'];
const FIELDS: Field[] = [
  { key: 'brand', label: 'Brand', placeholder: 'Bambu Lab' },
  { key: 'material', label: 'Material', type: 'select', required: true, options: MATERIALS.map((m) => ({ value: m, label: m })) },
  { key: 'name', label: 'Product name', placeholder: 'PLA Basic' },
  { key: 'color_name', label: 'Colour name', placeholder: 'Jade White' },
  { key: 'color_hex', label: 'Colour', type: 'color' },
  { key: 'price', label: 'Price paid for the spool', type: 'number' },
  { key: 'initial_g', label: 'Net weight when new (g)', type: 'number', required: true },
  { key: 'remaining_g', label: 'Remaining (g)', type: 'number', required: true },
  { key: 'low_g', label: 'Warn when below (g)', type: 'number' },
  { key: 'location', label: 'Storage location', placeholder: 'Dry box 2' },
  { key: 'purchased_at', label: 'Purchased', type: 'date' },
  { key: 'buy_url', label: 'Where to buy (link)', full: true, placeholder: 'https://…', hint: 'Shown on the reorder list.' },
  { key: 'no_reorder', label: 'Don’t put this filament on the reorder list', type: 'checkbox' },
  { key: 'archived', label: 'Archived (used up or discarded)', type: 'checkbox' },
  { key: 'notes', label: 'Notes', type: 'textarea' },
];
const NEW = { material: 'PLA', color_hex: '#888888', initial_g: 1000, remaining_g: 1000, low_g: 150, price: 0, quantity: 1 };
const QUANTITY: Field = { key: 'quantity', label: 'Number of identical spools', type: 'number', step: '1', hint: 'Adds this many separate spools. The price is per spool.' };
const MAX_QUANTITY = 100;

/** Adds one or more identical spools. */
async function addSpools({ quantity, ...spool }: any) {
  const n = Math.round(Number(quantity) || 1);
  if (n < 1 || n > MAX_QUANTITY) throw new Error(`Enter a number of spools between 1 and ${MAX_QUANTITY}`);
  await post('/spools', { ...spool, quantity: n });
}

const productKey = (s: any) => [s.brand, s.material, s.name, s.color_name].map((x) => String(x ?? '').trim().toLowerCase()).join('|');
const productName = (s: any) => [s.brand, s.name || s.material, s.color_name].filter(Boolean).join(' ');

/** Filaments to buy again: all spools of the same product together are at or below the warning level, or used up. */
function reorderList(spools: any[]) {
  const groups = new Map<string, any[]>();
  for (const s of spools) groups.set(productKey(s), [...(groups.get(productKey(s)) ?? []), s]);
  const out: any[] = [];
  for (const group of groups.values()) {
    const latest = [...group].sort((a, b) => b.id - a.id)[0];
    if (latest.no_reorder) continue;
    const active = group.filter((s) => !s.archived);
    const stock = active.reduce((a, s) => a + s.remaining_g, 0);
    const threshold = Math.max(...group.map((s) => s.low_g));
    if (stock > threshold) continue;
    out.push({ latest, stock, spools: active.length, buy_url: [...group].sort((a, b) => b.id - a.id).find((s) => s.buy_url)?.buy_url ?? '' });
  }
  return out.sort((a, b) => a.stock - b.stock);
}

function Reorder({ spools, onRestock }: { spools: any[]; onRestock: (s: any) => void }) {
  const list = reorderList(spools);
  if (!list.length) return <Empty>Nothing to reorder. A filament appears here when all its spools together are at or below its warning level, or used up.</Empty>;
  const copy = () => {
    const text = list.map((r) => `${productName(r.latest)} (${r.latest.material}): ${grams(r.stock)} left${r.buy_url ? ' ' + r.buy_url : ''}`).join('\n');
    navigator.clipboard.writeText(text).then(() => notify('Reorder list copied.'), () => notify('Could not copy to the clipboard.', 'error'));
  };
  return (
    <>
      <div className="row" style={{ marginBottom: 16 }}><span className="muted">{list.length} filament{list.length === 1 ? '' : 's'} to reorder</span><button onClick={copy}>Copy list</button></div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Filament</th><th>Material</th><th>In stock</th><th className="num">Last price</th><th /><th /></tr></thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.latest.id}>
                <td><Swatch color={r.latest.color_hex} /> <b>{productName(r.latest)}</b></td>
                <td>{r.latest.material}</td>
                <td>{r.stock > 0 ? <>{grams(r.stock)} on {r.spools} spool{r.spools === 1 ? '' : 's'} <Badge kind="warn">Low</Badge></> : <Badge kind="bad">Out of stock</Badge>}</td>
                <td className="num">{money(r.latest.price)}</td>
                <td>{r.buy_url ? <a href={r.buy_url} target="_blank" rel="noreferrer">Buy</a> : <span className="muted">No link saved</span>}</td>
                <td className="num"><button className="small" onClick={() => onRestock(r.latest)}>Add new spools</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function Filament({ view, id }: { view?: string; id?: number }) {
  const { data: spools, reload, loaded } = useData<any[]>('/spools', []);
  const [edit, setEdit] = useState<any>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [q, setQ] = useState('');
  const [tab, setTab] = useState('spools');
  const { data: drying, reload: reloadDrying } = useData<any>('/drying', { spools: [] });
  const dryOf = (id: number) => drying.spools.find((x: any) => x.id === id);
  const both = () => { reload(); reloadDrying(); };
  const toReorder = reorderList(spools).length;
  // A new delivery of a known filament: same details, full weight, no slot.
  const restock = (s: any) => setEdit({ ...NEW, brand: s.brand, material: s.material, name: s.name, color_name: s.color_name, color_hex: s.color_hex, price: s.price, initial_g: s.initial_g, remaining_g: s.initial_g, low_g: s.low_g, buy_url: s.buy_url, location: s.location });
  const active = spools.filter((s) => !s.archived);
  const shown = (showArchived ? spools : active).filter((s) => [s.brand, s.material, s.name, s.color_name, s.location].join(' ').toLowerCase().includes(q.toLowerCase()));
  const totalG = active.reduce((a, s) => a + s.remaining_g, 0);
  const scanned = view === 'spool' ? spools.find((s) => s.id === id) : undefined;
  const totalValue = active.reduce((a, s) => a + (s.initial_g ? (s.price * s.remaining_g) / s.initial_g : 0), 0);
  if (view === 'labels') return <><PageHead title="Spool labels" /><Labels spools={shown.filter((s) => !s.archived)} /></>;
  return (
    <>
      <PageHead title="Filament">
        <input type="search" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search spools" />
        <a className="button" href="#/filament/labels">Print labels</a>
        <button className="primary" onClick={() => setEdit(NEW)}>Add spools</button>
      </PageHead>
      <p className="muted">{active.length} spools · {grams(totalG)} in stock · worth {money(totalValue)}
        {' · '}<label className="inline"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label>
      </p>
      <Tabs value={tab} onChange={setTab} tabs={[['spools', 'Spools'], ['reorder', `Reorder list${toReorder ? ` (${toReorder})` : ''}`], ['colours', 'Colours'], ['prices', 'Price history']]} />
      {tab === 'colours' && <SwatchWall spools={spools} onOpen={setEdit} />}
      {tab === 'reorder' && <Reorder spools={spools} onRestock={restock} />}
      {tab === 'prices' && <Prices spools={spools} />}
      {tab === 'spools' && loaded && !spools.length && <Empty>No spools yet. Add your filament here, then link spools to AMS slots on a printer's page so usage is tracked automatically.</Empty>}
      {tab === 'spools' && shown.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Spool</th><th>Material</th><th>Remaining</th><th className="num">Price</th><th className="num">Per kg</th><th>Loaded in</th><th>Location</th></tr></thead>
            <tbody>
              {shown.map((s) => {
                const pct = s.initial_g ? (s.remaining_g / s.initial_g) * 100 : 0;
                const low = s.remaining_g <= s.low_g;
                return (
                  <tr key={s.id} className={'click' + (s.archived ? ' faded' : '')} onClick={() => setEdit(s)}>
                    <td><div className="spool-cell"><Ring value={pct} size={32} stroke={6} color={s.color_hex || '#888888'} /><div><b>{[s.brand, s.name].filter(Boolean).join(' ') || s.material}</b>{s.rfid_uuid && <> <Badge kind="info">RFID</Badge></>}<br /><small className="muted">{s.color_name || s.color_hex}</small></div></div></td>
                    <td>{s.material}</td>
                    <td style={{ minWidth: 152 }}><Bar value={pct} kind={low ? 'bad' : ''} /><small>{grams(s.remaining_g)} of {grams(s.initial_g)} {low && !s.archived && <Badge kind="bad">Low</Badge>}{dryOf(s.id)?.dry_due && <Badge kind="warn">Dry before use</Badge>}</small></td>
                    <td className="num">{money(s.price)}</td>
                    <td className="num">{s.initial_g ? money((s.price / s.initial_g) * 1000) : ''}</td>
                    <td>{s.printer_id ? `${s.printer_name} · ${slotName(s.ams_id, s.tray_id)}` : <span className="muted">–</span>}</td>
                    <td>{s.location}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {scanned && !edit && <SpoolSheet spool={scanned} reload={reload} onClose={() => { location.hash = '#/filament'; }} onEdit={() => setEdit(scanned)} />}
      {view === 'spool' && loaded && !scanned && <div className="notice warn">This label belongs to a spool that no longer exists.</div>}
      {edit && (
        <FormModal title={edit.id ? 'Edit spool' : 'Add spools'} initial={edit} onClose={() => setEdit(null)}
          fields={edit.id ? FIELDS : [...FIELDS.slice(0, 6), QUANTITY, ...FIELDS.slice(6).filter((f) => f.key !== 'archived')]}
          saveLabel={edit.id ? undefined : 'Add'}
          onSave={(v) => (edit.id ? put(`/spools/${edit.id}`, v) : addSpools(v)).then(reload)}
          onDelete={edit.id ? () => del(`/spools/${edit.id}`).then(reload) : undefined}>
          {edit.id ? <SpoolCare spool={edit} drying={dryOf(edit.id)} reload={both} onClose={() => setEdit(null)} /> : null}
        </FormModal>
      )}
    </>
  );
}
