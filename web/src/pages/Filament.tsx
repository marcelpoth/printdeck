import { useState } from 'react';
import { useData, post, put, del, money, grams, slotName } from '../api';
import { Badge, Bar, Empty, FormModal, PageHead, Swatch } from '../ui';
import type { Field } from '../ui';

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

export function Filament() {
  const { data: spools, reload, loaded } = useData<any[]>('/spools', []);
  const [edit, setEdit] = useState<any>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [q, setQ] = useState('');
  const active = spools.filter((s) => !s.archived);
  const shown = (showArchived ? spools : active).filter((s) => [s.brand, s.material, s.name, s.color_name, s.location].join(' ').toLowerCase().includes(q.toLowerCase()));
  const totalG = active.reduce((a, s) => a + s.remaining_g, 0);
  const totalValue = active.reduce((a, s) => a + (s.initial_g ? (s.price * s.remaining_g) / s.initial_g : 0), 0);
  return (
    <>
      <PageHead title="Filament">
        <input type="search" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search spools" />
        <button className="primary" onClick={() => setEdit(NEW)}>Add spools</button>
      </PageHead>
      <p className="muted">{active.length} spools · {grams(totalG)} in stock · worth {money(totalValue)}
        {' · '}<label className="inline"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label>
      </p>
      {loaded && !spools.length && <Empty>No spools yet. Add your filament here, then link spools to AMS slots on a printer's page so usage is tracked automatically.</Empty>}
      {shown.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Spool</th><th>Material</th><th>Remaining</th><th className="num">Price</th><th className="num">Per kg</th><th>Loaded in</th><th>Location</th></tr></thead>
            <tbody>
              {shown.map((s) => {
                const pct = s.initial_g ? (s.remaining_g / s.initial_g) * 100 : 0;
                const low = s.remaining_g <= s.low_g;
                return (
                  <tr key={s.id} className={'click' + (s.archived ? ' faded' : '')} onClick={() => setEdit(s)}>
                    <td><Swatch color={s.color_hex} /> <b>{[s.brand, s.name].filter(Boolean).join(' ') || s.material}</b> <span className="muted">{s.color_name}</span></td>
                    <td>{s.material}</td>
                    <td style={{ minWidth: 150 }}><Bar value={pct} kind={low ? 'bad' : ''} /><small>{grams(s.remaining_g)} of {grams(s.initial_g)} {low && !s.archived && <Badge kind="bad">Low</Badge>}</small></td>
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
      {edit && (
        <FormModal title={edit.id ? 'Edit spool' : 'Add spools'} initial={edit} onClose={() => setEdit(null)}
          fields={edit.id ? FIELDS : [...FIELDS.slice(0, 6), QUANTITY, ...FIELDS.slice(6).filter((f) => f.key !== 'archived')]}
          saveLabel={edit.id ? undefined : 'Add'}
          onSave={(v) => (edit.id ? put(`/spools/${edit.id}`, v) : addSpools(v)).then(reload)}
          onDelete={edit.id ? () => del(`/spools/${edit.id}`).then(reload) : undefined} />
      )}
    </>
  );
}
