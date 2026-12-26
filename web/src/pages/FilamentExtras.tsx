import { Fragment, useState } from 'react';
import qrcode from 'qrcode-generator';
import { useData, usePrinterStates, post, attempt, money, grams, day, slotName } from '../api';
import { Empty, Modal, Swatch } from '../ui';

const spoolTitle = (s: any) => [s.brand, s.name || s.material].filter(Boolean).join(' ');

// ---------- Price history ----------
/** What was paid per kilo over time, per brand, material and product (colours together). */
export function Prices({ spools }: { spools: any[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const groups = new Map<string, { title: string; material: string; buys: { date: string; perKg: number; spools: number }[] }>();
  for (const s of spools) {
    if (!(s.price > 0) || !(s.initial_g > 0)) continue;
    const key = [s.brand, s.material, s.name].map((x) => String(x ?? '').trim().toLowerCase()).join('|');
    const g = groups.get(key) ?? { title: spoolTitle(s), material: s.material, buys: [] as { date: string; perKg: number; spools: number }[] };
    const date = String(s.purchased_at || s.created_at || '').slice(0, 10);
    const perKg = Math.round((s.price / s.initial_g) * 100000) / 100;
    const same = g.buys.find((b) => b.date === date && b.perKg === perKg);
    if (same) same.spools++;
    else g.buys.push({ date, perKg, spools: 1 });
    groups.set(key, g);
  }
  const rows = [...groups.entries()].map(([key, g]) => {
    const buys = g.buys.sort((a, b) => a.date.localeCompare(b.date));
    const count = buys.reduce((a, b) => a + b.spools, 0);
    const last = buys[buys.length - 1];
    const prev = buys.length > 1 ? buys[buys.length - 2] : null;
    return {
      key, ...g, buys, count, last, change: prev ? ((last.perKg - prev.perKg) / prev.perKg) * 100 : null,
      min: Math.min(...buys.map((b) => b.perKg)), max: Math.max(...buys.map((b) => b.perKg)),
      avg: buys.reduce((a, b) => a + b.perKg * b.spools, 0) / count,
    };
  }).sort((a, b) => a.title.localeCompare(b.title));
  if (!rows.length) return <Empty>No prices yet. Enter the price paid when you add spools, and this shows what each filament has cost per kilo over time.</Empty>;
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th>Filament</th><th>Material</th><th className="num">Spools bought</th><th className="num">Latest per kg</th><th className="num">Since the purchase before</th><th className="num">Lowest</th><th className="num">Highest</th><th className="num">Average</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <Fragment key={r.key}>
              <tr className="click" onClick={() => setOpen(open === r.key ? null : r.key)}>
                <td><b>{r.title}</b></td><td>{r.material}</td><td className="num">{r.count}</td><td className="num"><b>{money(r.last.perKg)}</b></td>
                <td className="num">{r.change == null ? <span className="muted">–</span> : Math.abs(r.change) < 0.05 ? 'Same' : <span className={r.change > 0 ? 'bad-text' : 'ok-text'}>{r.change > 0 ? '+' : '−'}{Math.abs(r.change).toFixed(1)}%</span>}</td>
                <td className="num">{money(r.min)}</td><td className="num">{money(r.max)}</td><td className="num">{money(r.avg)}</td>
              </tr>
              {open === r.key && [...r.buys].reverse().map((b) => (
                <tr key={b.date + b.perKg} className="sub"><td colSpan={2}>{day(b.date) || 'No date'}</td><td className="num">{b.spools}</td><td className="num">{money(b.perKg)}</td><td colSpan={4} /></tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------- Labels with a QR code ----------
const spoolLink = (id: number) => `${location.origin}${location.pathname}#/filament/spool/${id}`;

function Qr({ text }: { text: string }) {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
  return <svg className="qr" viewBox={`0 0 ${n} ${n}`} shapeRendering="crispEdges" role="img" aria-label="QR code"><path d={d} /></svg>;
}

export function Labels({ spools }: { spools: any[] }) {
  const [off, setOff] = useState<Set<number>>(new Set());
  const [single, setSingle] = useState(false);
  const toggle = (id: number) => {
    const next = new Set(off);
    if (!next.delete(id)) next.add(id);
    setOff(next);
  };
  const count = spools.length - off.size;
  return (
    <>
      <div className="no-print">
        <div className="row">
          <a href="#/filament">← Back to filament</a>
          <span className="spacer" />
          <button className="ghost" onClick={() => setOff(off.size ? new Set() : new Set(spools.map((s) => s.id)))}>{off.size ? 'Select all' : 'Select none'}</button>
          <button className="primary" disabled={!count} onClick={() => window.print()}>Print {count} label{count === 1 ? '' : 's'}</button>
        </div>
        <p className="muted">Click a label to leave it out. Scanning a label with your phone opens that spool here, so the phone must be able to reach this address: <code>{location.origin}</code>
          {' · '}<label className="inline"><input type="checkbox" checked={single} onChange={(e) => setSingle(e.target.checked)} /> One label per page, 62 × 29 mm (label printer)</label>
        </p>
      </div>
      {single && <style>{'@page { size: 62mm 29mm; margin: 0 }'}</style>}
      {!spools.length && <Empty>No spools to make labels for.</Empty>}
      <div className={'labels' + (single ? ' single' : '')}>
        {spools.map((s) => (
          <div key={s.id} className={'label' + (off.has(s.id) ? ' off' : '')} onClick={() => toggle(s.id)}>
            <Qr text={spoolLink(s.id)} />
            <div>
              <b>{spoolTitle(s)}</b>
              <span><Swatch color={s.color_hex} /> {s.color_name || s.color_hex}</span>
              <small>{s.material} · {grams(s.initial_g)} · #{s.id}</small>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

// ---------- A spool opened from its label ----------
export function SpoolSheet({ spool, onClose, onEdit, reload }: { spool: any; onClose: () => void; onEdit: () => void; reload: () => void }) {
  const { data: printers } = useData<any[]>('/printers', []);
  const states = usePrinterStates();
  const [slot, setSlot] = useState('');
  const slots = printers.flatMap((p) => {
    const s = states[p.id];
    if (!s?.online) return [];
    return [...s.ams.flatMap((a) => a.trays), ...(s.external ? [s.external] : [])].map((t) => ({
      value: `${p.id}:${t.ams_id}:${t.tray_id}`,
      label: `${p.name} · ${slotName(t.ams_id, t.tray_id)}${t.type ? ` (printer reports ${t.name || t.type})` : ' (empty)'}`,
    }));
  });
  const assign = (body: any, text: string) => attempt(() => post(`/spools/${spool.id}/assign`, body).then(reload), text);
  const pct = spool.initial_g ? Math.round((spool.remaining_g / spool.initial_g) * 100) : 0;
  return (
    <Modal title={spoolTitle(spool)} onClose={onClose}>
      <dl className="facts">
        <dt>Colour</dt><dd><Swatch color={spool.color_hex} /> {spool.color_name || spool.color_hex}</dd>
        <dt>Material</dt><dd>{spool.material}</dd>
        <dt>Remaining</dt><dd>{grams(spool.remaining_g)} of {grams(spool.initial_g)} ({pct}%)</dd>
        <dt>Loaded in</dt><dd>{spool.printer_id ? `${spool.printer_name} · ${slotName(spool.ams_id, spool.tray_id)}` : 'Not in a printer'}</dd>
        {spool.location && <><dt>Stored in</dt><dd>{spool.location}</dd></>}
      </dl>
      <h4>Put it in a printer</h4>
      {slots.length ? (
        <div className="map-row">
          <select value={slot} onChange={(e) => setSlot(e.target.value)} aria-label="Slot">
            <option value="">Choose a slot</option>
            {slots.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <button className="primary" disabled={!slot} onClick={() => { const [printer_id, ams_id, tray_id] = slot.split(':').map(Number); assign({ printer_id, ams_id, tray_id }, 'Spool linked to the slot.'); }}>Link to this slot</button>
        </div>
      ) : <p className="muted">No printer is online.</p>}
      <footer>
        {spool.printer_id != null && <button className="ghost" onClick={() => assign({}, 'Spool taken out of the printer.')}>Take out of the printer</button>}
        <span className="spacer" />
        <button className="ghost" onClick={onEdit}>Edit details</button>
        <button className="primary" onClick={onClose}>Done</button>
      </footer>
    </Modal>
  );
}
