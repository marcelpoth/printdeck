import { useEffect, useState } from 'react';
import { useData, api, post, put, del, attempt, notify, money, grams, dur, day } from '../api';
import { Badge, Empty, Fields, Modal, PageHead, Ring, Status, STATUS_LABEL, Swatch } from '../ui';

// ---------- Quote calculator ----------
export function QuoteTab({ onCreated }: { onCreated: (id: number) => void }) {
  const { data: files } = useData<any[]>('/files', []);
  const { data: printers } = useData<any[]>('/printers', []);
  const { data: customers } = useData<any[]>('/customers', []);
  const { data: settings } = useData<any>('/settings', {});
  const printable = files.filter((f) => f.printable);
  const [v, setV] = useState<any>({ copies: 1, labour_min: 0 });
  const [q, setQ] = useState<any>(null);
  const file = printable.find((f) => f.id === Number(v.file_id));
  const plate = file?.plates.some((p: any) => p.index === Number(v.plate)) ? Number(v.plate) : null;
  useEffect(() => {
    if (!v.file_id) return setQ(null);
    let stale = false;
    post('/quote', { ...v, plate }).then((r) => !stale && setQ(r)).catch(() => !stale && setQ(null));
    return () => { stale = true; };
  }, [JSON.stringify(v), plate]);
  if (!printable.length) return <Empty>Upload a sliced <code>.gcode.3mf</code> file to the Library first. The price is worked out from the slicer’s time and filament figures.</Empty>;
  return (
    <div className="grid two">
      <section className="panel">
        <h3>What to print</h3>
        <Fields values={v} onChange={setV} fields={[
          { key: 'file_id', label: 'Sliced file', type: 'select', full: true, options: printable.map((f) => ({ value: f.id, label: f.name })) },
          ...(file && file.plates.length > 1 ? [{ key: 'plate', label: 'Plates', type: 'select' as const, required: true, options: [{ value: '', label: `All ${file.plates.length} plates` }, ...file.plates.map((p: any) => ({ value: p.index, label: `Only plate ${p.index}` }))] }] : []),
          { key: 'copies', label: 'Copies', type: 'number', step: '1' },
          { key: 'printer_id', label: 'Printer', type: 'select', options: printers.map((p) => ({ value: p.id, label: p.name })), hint: 'Sets the power and machine rate.' },
          { key: 'labour_min', label: 'Your time (minutes)', type: 'number', step: '1', hint: Number(settings.labour_rate) > 0 ? `Charged at ${money(Number(settings.labour_rate))} per hour.` : 'Set an hourly rate under Settings → Costs to charge for it.' },
          { key: 'markup_pct', label: 'Markup (%)', type: 'number', placeholder: String(settings.markup_pct ?? '') },
          { key: 'customer_id', label: 'Customer', type: 'select', options: customers.map((c) => ({ value: c.id, label: c.name })) },
        ]} />
      </section>
      <section className="panel">
        <h3>Price</h3>
        {!q ? <p className="muted">Choose a file to see the price.</p> : (
          <>
            <div className="pc-body"><div className="grow"><span className="overline">Price excluding VAT</span><br /><b className="big-num">{money(q.price)}</b><br /><span className="muted">{money(q.unit_price)} each · {dur(q.hours * 3600)} · {grams(q.grams)}</span></div></div>
            <dl className="facts totals">
              <dt>Filament</dt><dd>{money(q.filament)}</dd>
              <dt>Electricity</dt><dd>{money(q.energy)}</dd>
              <dt>Machine time</dt><dd>{money(q.machine)}</dd>
              <dt>Your time</dt><dd>{money(q.labour)}</dd>
              <dt><b>Cost</b></dt><dd><b>{money(q.cost)}</b></dd>
              <dt>Markup {q.markup_pct}%</dt><dd>{money(q.price - q.cost)}</dd>
              <dt>VAT {settings.vat_rate}%</dt><dd>{money((q.price * Number(settings.vat_rate || 0)) / 100)}</dd>
              <dt><b>Total including VAT</b></dt><dd><b>{money(q.price * (1 + Number(settings.vat_rate || 0) / 100))}</b></dd>
            </dl>
            <div>{q.filaments.map((f: any, i: number) => <span key={i} className="chip"><Swatch color={f.color} /> {f.type} {grams(f.grams * q.copies)}</span>)}</div>
            <footer><span className="spacer" />
              <button className="primary" onClick={() => attempt(async () => {
                const r = await post('/orders', { title: q.name, status: 'quote', customer_id: v.customer_id || null, items: [{ description: q.name, qty: q.copies, unit_price: Math.round(q.unit_price * 100) / 100, file_id: q.file_id, plate: q.plate }] });
                notify('Quote created.');
                onCreated(r.id);
              })}>Create quote</button>
            </footer>
          </>
        )}
      </section>
    </div>
  );
}

// ---------- Printable quote or invoice (use the browser's "Save as PDF") ----------
export function OrderPrint({ id }: { id: number }) {
  const { data: o } = useData<any>(`/orders/${id}`, null);
  const { data: s } = useData<any>('/settings', {});
  const { data: customers } = useData<any[]>('/customers', []);
  if (!o) return <PageHead title="Order" />;
  const c = customers.find((x) => x.id === o.customer_id);
  const kind = o.status === 'quote' ? 'Quote' : 'Invoice';
  const vat = (o.subtotal * o.vat_rate) / 100;
  return (
    <>
      <PageHead title={`${kind} ${o.number}`}>
        <a className="button ghost" href={`#/orders/${id}`}>Back to the order</a>
        <button onClick={() => window.print()}>Print</button>
        <a className="button primary" href={`/api/orders/${id}/pdf`} download>Download PDF</a>
      </PageHead>
      <article className="paper">
        <header>
          <div>{s.business_logo ? <img src={s.business_logo} alt="" /> : null}<h2>{s.business_name || 'Your business name'}</h2><p className="pre">{s.business_address}</p></div>
          <div className="right"><h1>{kind}</h1><p>No. {o.number}<br />Date {day(new Date().toISOString())}{o.due_date ? <><br />{o.status === 'quote' ? 'Valid until' : 'Due'} {day(o.due_date)}</> : null}</p></div>
        </header>
        {c && <section><span className="overline">To</span><p className="pre"><b>{c.name}</b>{c.address ? '\n' + c.address : ''}{c.email ? '\n' + c.email : ''}</p></section>}
        <h3>{o.title}</h3>
        <table>
          <thead><tr><th>Description</th><th className="num">Quantity</th><th className="num">Unit price</th><th className="num">Amount</th></tr></thead>
          <tbody>{o.items.map((i: any) => <tr key={i.id}><td>{i.description}</td><td className="num">{i.qty}</td><td className="num">{money(i.unit_price)}</td><td className="num">{money(i.qty * i.unit_price)}</td></tr>)}</tbody>
        </table>
        <dl className="facts totals">
          <dt>Subtotal</dt><dd>{money(o.subtotal)}</dd>
          <dt>VAT {o.vat_rate}%</dt><dd>{money(vat)}</dd>
          <dt><b>Total</b></dt><dd><b>{money(o.subtotal + vat)}</b></dd>
        </dl>
        {o.notes && <p className="pre">{o.notes}</p>}
        {s.business_payment && <section><span className="overline">Payment</span><p className="pre">{s.business_payment}</p></section>}
      </article>
      {!s.business_name && <p className="muted no-print">Add your business name, address, payment details and logo under Settings → Business details.</p>}
    </>
  );
}

// ---------- Status page a customer can open without signing in ----------
export function PublicStatus({ token }: { token: string }) {
  const [o, setO] = useState<any>(null);
  const [gone, setGone] = useState(false);
  useEffect(() => {
    const load = () => fetch(`/api/public/order/${encodeURIComponent(token)}`).then(async (r) => (r.ok ? setO(await r.json()) : setGone(true))).catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [token]);
  const steps = ['accepted', 'in_progress', 'done', 'delivered'];
  const at = o ? steps.indexOf(o.status) : -1;
  return (
    <div className="login">
      <div className="panel public">
        {gone ? <p>This link is not valid any more.</p> : !o ? <p className="muted">Loading…</p> : (
          <>
            <span className="overline">{o.business || 'Order status'}</span>
            <h1>{o.title}</h1>
            <p className="muted">Order {o.number}{o.due_date ? ` · due ${day(o.due_date)}` : ''}</p>
            {o.status === 'quote' || o.status === 'cancelled' ? <p><Status value={o.status} /></p> : (
              <ol className="steps">{steps.map((s, i) => <li key={s} className={i < at ? 'done' : i === at ? 'now' : ''}><i />{STATUS_LABEL[s]}</li>)}</ol>
            )}
            {o.status === 'in_progress' && <p>{o.prints.done} printed{o.prints.printing ? `, ${o.prints.printing} printing now${o.prints.progress != null ? ` (${Math.round(o.prints.progress)}%)` : ''}` : ''}{o.prints.waiting ? `, ${o.prints.waiting} waiting` : ''}.</p>}
            <ul className="list">{o.items.map((i: any, n: number) => <li key={n}><span>{i.description}</span><span className="muted">× {i.qty}</span></li>)}</ul>
          </>
        )}
      </div>
    </div>
  );
}

/** Buttons in the order dialog: the printable page and the customer's link. */
export function OrderExtras({ order, onChange }: { order: any; onChange: (patch: any) => void }) {
  const link = order.public_token ? `${location.origin}/#/status/${order.public_token}` : '';
  return (
    <div className="subpanel">
      <h4>Share</h4>
      <div className="row" style={{ justifyContent: 'flex-start', flexWrap: 'wrap' }}>
        <a className="button" href={`#/orders/print/${order.id}`}>{order.status === 'quote' ? 'Quote' : 'Invoice'} as PDF</a>
        {!link ? <button type="button" onClick={() => attempt(() => post(`/orders/${order.id}/share`).then((r) => onChange({ public_token: r.token })))}>Create a status link for the customer</button> : (
          <>
            <button type="button" onClick={() => navigator.clipboard?.writeText(link).then(() => notify('Link copied.'), () => notify(link))}>Copy the customer’s status link</button>
            <button type="button" className="ghost danger" onClick={() => attempt(() => del(`/orders/${order.id}/share`).then(() => onChange({ public_token: null })), 'The link no longer works.')}>Turn the link off</button>
          </>
        )}
      </div>
      {link && <p className="muted"><code>{link}</code><br />Shows the status and the items, never prices. The customer must be able to reach this address.</p>}
    </div>
  );
}

// ---------- Project: a parts list ----------
export function ProjectPage({ id }: { id: number }) {
  const { data: p, reload } = useData<any>(`/projects/${id}`, null);
  if (!p) return <PageHead title="Project" />;
  const need = (f: any) => Math.max(0, f.project_qty - f.printed);
  const total = p.parts.reduce((a: number, f: any) => a + f.project_qty, 0);
  const done = p.parts.reduce((a: number, f: any) => a + Math.min(f.printed, f.project_qty), 0);
  const hoursLeft = p.parts.reduce((a: number, f: any) => a + need(f) * f.hours, 0);
  const gramsLeft = p.parts.reduce((a: number, f: any) => a + need(f) * f.grams, 0);
  const missing = p.parts.some((f: any) => f.printable && f.printed + f.waiting < f.project_qty);
  return (
    <>
      <PageHead title={p.name}>
        <button className="primary" disabled={!missing} onClick={() => attempt(() => post(`/projects/${id}/queue`).then((r) => { notify(`${r.added} print${r.added === 1 ? '' : 's'} added to the queue.`); reload(); }))}>Queue what is missing</button>
      </PageHead>
      <p className="muted crumbs"><a href="#/library">Library</a> / Project</p>
      <div className="tiles">
        <div className="tile"><span>Parts printed</span><b>{done} of {total}</b><small>{total ? Math.round((done / total) * 100) : 0}% complete</small></div>
        <div className="tile"><span>Print time left</span><b>{dur(hoursLeft * 3600)}</b><small>from the slicer</small></div>
        <div className="tile"><span>Filament left to use</span><b>{grams(gramsLeft)}</b><small>from the slicer</small></div>
      </div>
      {!p.parts.length ? <Empty>No files in this project yet. Open a file in the Library and choose this project.</Empty> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Part</th><th className="num">Needed</th><th className="num">Printed</th><th className="num">In queue</th><th className="num">Time each</th><th className="num">Filament each</th><th>Status</th></tr></thead>
            <tbody>
              {p.parts.map((f: any) => (
                <tr key={f.id}>
                  <td><a href={`#/library/${f.id}`}><b>{f.name}</b></a>{f.plate_count > 1 && <small className="muted"> · {f.plate_count} plates</small>}</td>
                  <td className="num"><input type="number" min="0" step="1" defaultValue={f.project_qty} aria-label={`Needed of ${f.name}`} style={{ width: 72 }}
                    onBlur={(e) => Number(e.target.value) !== f.project_qty && attempt(() => put(`/files/${f.id}`, { project_qty: Number(e.target.value) || 0 }).then(reload))} /></td>
                  <td className="num">{f.printed}</td><td className="num">{f.waiting}</td>
                  <td className="num">{f.hours ? dur(f.hours * 3600) : '–'}</td><td className="num">{f.grams ? grams(f.grams) : '–'}</td>
                  <td>{f.printed >= f.project_qty ? <Badge kind="ok">Done</Badge> : !f.printable ? <Badge kind="muted">Not sliced</Badge> : f.waiting ? <Badge kind="info">Queued</Badge> : <Badge kind="warn">{need(f)} to print</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

// ---------- Filament: colour overview, weighing, drying ----------
export function SwatchWall({ spools, onOpen }: { spools: any[]; onOpen: (s: any) => void }) {
  const active = spools.filter((s) => !s.archived);
  const materials = [...new Set(active.map((s) => s.material))].sort();
  if (!active.length) return <Empty>No spools yet.</Empty>;
  return (
    <>
      {materials.map((m) => {
        const list = active.filter((s) => s.material === m).sort((a, b) => hue(a.color_hex) - hue(b.color_hex));
        return (
          <section key={m}>
            <h3>{m} <small className="muted">· {list.length} spool{list.length === 1 ? '' : 's'} · {grams(list.reduce((a, s) => a + s.remaining_g, 0))}</small></h3>
            <div className="wall">
              {list.map((s) => (
                <button key={s.id} className="wall-item" onClick={() => onOpen(s)} title={`${[s.brand, s.name, s.color_name].filter(Boolean).join(' ')} · ${grams(s.remaining_g)}`}>
                  <Ring value={s.initial_g ? (s.remaining_g / s.initial_g) * 100 : 0} size={64} stroke={12} color={s.color_hex || '#888888'} />
                  <small>{s.color_name || s.color_hex}</small>
                </button>
              ))}
            </div>
          </section>
        );
      })}
    </>
  );
}
function hue(hex?: string) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex ?? '');
  if (!m) return 999;
  const [r, g, b] = m.slice(1).map((x) => parseInt(x, 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d < 0.08) return 400 + (1 - max) * 100; // greys last, light to dark
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

// Typical weights of an empty spool, in grams.
const EMPTY_SPOOL: [RegExp, number][] = [[/bambu/i, 250], [/esun/i, 224], [/polymaker/i, 140], [/prusa/i, 201], [/sunlu/i, 133], [/elegoo/i, 160], [/overture/i, 237], [/creality/i, 135]];
/** Drying and weighing, shown in the spool's edit dialog. */
export function SpoolCare({ spool, drying, reload, onClose }: { spool: any; drying?: any; reload: () => void; onClose: () => void }) {
  const guess = spool.empty_g ?? EMPTY_SPOOL.find(([re]) => re.test(spool.brand ?? ''))?.[1] ?? 200;
  const [w, setW] = useState<any>({ gross: '', empty: guess });
  const left = w.gross === '' ? null : Math.max(0, Number(w.gross) - Number(w.empty || 0));
  return (
    <div className="subpanel">
      <h4>Drying</h4>
      <div className="row" style={{ justifyContent: 'flex-start', flexWrap: 'wrap' }}>
        <span>{spool.dried_at ? `Last dried ${day(spool.dried_at)}` : 'Never marked as dried'}{drying?.dry_limit ? ` · ${drying.dry_days} of ${drying.dry_limit} days` : ''} {drying?.dry_due && <Badge kind="warn">Dry before use</Badge>}</span>
        <button type="button" className="small" onClick={() => attempt(() => post(`/spools/${spool.id}/dried`).then(reload), 'Marked as dried today.').then((ok) => ok && onClose())}>Dried today</button>
      </div>
      <h4>Weigh the spool</h4>
      <div className="row" style={{ justifyContent: 'flex-start', flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label className="stack"><small>Weight on the scale (g)</small><input type="number" value={w.gross} onChange={(e) => setW({ ...w, gross: e.target.value })} style={{ width: 120 }} /></label>
        <label className="stack"><small>Empty spool (g)</small><input type="number" value={w.empty} onChange={(e) => setW({ ...w, empty: e.target.value })} style={{ width: 120 }} /></label>
        <button type="button" disabled={left === null} onClick={() => attempt(() => put(`/spools/${spool.id}`, { remaining_g: left, empty_g: Number(w.empty) || 0 }).then(reload), `Remaining set to ${grams(left ?? 0)}.`).then((ok) => ok && onClose())}>
          {left === null ? 'Set remaining' : `Set remaining to ${grams(left)}`}
        </button>
      </div>
    </div>
  );
}

// ---------- Settings panels ----------
const flag = (v: any) => v === '1' || v === 1;

export function MoreSettings({ v, setV }: { v: any; setV: (v: any) => void }) {
  const toggle = (key: string, label: string) => (
    <label className="confirm"><input type="checkbox" checked={flag(v[key])}
      onChange={(e) => { const val = e.target.checked ? '1' : '0'; setV({ ...v, [key]: val }); attempt(() => put('/settings', { [key]: val }), 'Saved.'); }} /> {label}</label>
  );
  const save = (keys: string[], after?: (s: any) => void) => (e: any) => {
    e.preventDefault();
    attempt(() => put('/settings', Object.fromEntries(keys.map((k) => [k, v[k] ?? '']))).then((s) => after?.(s)), 'Saved.');
  };
  return (
    <>
      <section className="panel narrow">
        <h3>Queue</h3>
        {toggle('auto_dispatch', 'Start the next print by itself when a printer is free')}
        <p className="muted">A print is only started on a printer whose build plate you have marked clear, with the right filament loaded. With several printers, a job without a chosen printer goes to the free printer whose loaded filament matches best.</p>
      </section>
      <section className="panel narrow">
        <h3>Drying</h3>
        <form onSubmit={save(['dry_limits'])}>
          <Fields values={v} onChange={setV} fields={[{ key: 'dry_limits', label: 'Days in the open before a spool should be dried', full: true, hint: 'Material and days, separated by commas. Counted from when the spool was last marked as dried, or bought.' }]} />
          <footer><span className="spacer" /><button className="primary">Save</button></footer>
        </form>
      </section>
      <section className="panel narrow">
        <h3>Business details</h3>
        <p className="muted">Shown on quotes and invoices, and on the customer’s status page.</p>
        <form onSubmit={save(['business_name', 'business_address', 'business_payment', 'business_logo', 'labour_rate'])}>
          <Fields values={v} onChange={setV} fields={[
            { key: 'business_name', label: 'Name', full: true },
            { key: 'business_address', label: 'Address and company details', type: 'textarea' },
            { key: 'business_payment', label: 'Payment details', type: 'textarea' },
            { key: 'labour_rate', label: 'Your hourly rate', type: 'number', hint: 'Used by the quote calculator.' },
          ]} />
          <div className="row" style={{ justifyContent: 'flex-start', marginTop: 16 }}>
            {v.business_logo ? <img src={v.business_logo} alt="Logo" style={{ maxHeight: 48, maxWidth: 160 }} /> : <span className="muted">No logo</span>}
            <label className="button">Choose a logo<input type="file" accept="image/png,image/jpeg,image/svg+xml,image/webp" hidden onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              if (f.size > 290_000) return notify('Use a logo smaller than 300 kB.', 'error');
              const r = new FileReader();
              r.onload = () => setV({ ...v, business_logo: String(r.result) });
              r.readAsDataURL(f);
            }} /></label>
            {v.business_logo && <button type="button" className="ghost" onClick={() => setV({ ...v, business_logo: '' })}>Remove</button>}
          </div>
          <footer><span className="spacer" /><button className="primary">Save</button></footer>
        </form>
      </section>
      <section className="panel narrow">
        <h3>Home Assistant</h3>
        <p className="muted">Publishes each printer’s status, progress, time left and temperatures, and the queue length, to an MQTT broker. Home Assistant finds them by itself (MQTT discovery).</p>
        <form onSubmit={(e) => {
          e.preventDefault();
          attempt(() => put('/settings', { ha_mqtt_url: v.ha_mqtt_url ?? '', ha_mqtt_user: v.ha_mqtt_user ?? '', ha_mqtt_pass: v.ha_mqtt_pass ?? '' }).then((s) => setTimeout(() => api('/settings').then((n) => setV({ ...n, ha_mqtt_pass: '' })), 2500) && setV({ ...s, ha_mqtt_pass: '' })), 'Saved.');
        }}>
          <Fields values={v} onChange={setV} fields={[
            { key: 'ha_mqtt_url', label: 'MQTT broker address', full: true, placeholder: 'mqtt://192.168.1.10:1883', hint: 'Leave empty to turn this off.' },
            { key: 'ha_mqtt_user', label: 'User name' },
            { key: 'ha_mqtt_pass', label: 'Password', type: 'password', placeholder: v.ha_mqtt_pass_set ? 'Saved. Type to replace it.' : '' },
          ]} />
          <footer><span className="muted">Status: {v.ha_status ?? 'off'}</span><span className="spacer" /><button className="primary">Save</button></footer>
        </form>
      </section>
    </>
  );
}

export function UsersPanel() {
  const { data: users, reload } = useData<any[]>('/users', []);
  const [n, setN] = useState<any>({ role: 'viewer' });
  return (
    <section className="panel narrow">
      <h3>Other users</h3>
      <p className="muted">You sign in with the password alone. People you add here sign in with a user name and their own password. A viewer can look at everything but change nothing.</p>
      <ul className="list">
        {users.map((u) => (
          <li key={u.id}>
            <span className="grow"><b>{u.username}</b> <Badge kind={u.role === 'admin' ? 'info' : 'muted'}>{u.role === 'admin' ? 'Can change' : 'Viewer'}</Badge></span>
            <button className="ghost small" onClick={() => attempt(() => put(`/users/${u.id}`, { role: u.role === 'admin' ? 'viewer' : 'admin' }).then(reload))}>{u.role === 'admin' ? 'Make viewer' : 'Allow changes'}</button>
            <button className="ghost small" onClick={() => { const p = prompt(`New password for ${u.username} (at least 8 characters)`); if (p) attempt(() => put(`/users/${u.id}`, { password: p }), 'Password changed.'); }}>Password</button>
            <button className="ghost small danger" onClick={() => confirm(`Remove ${u.username}?`) && attempt(() => del(`/users/${u.id}`).then(reload))}>Remove</button>
          </li>
        ))}
        {!users.length && <li className="muted">No other users.</li>}
      </ul>
      <form onSubmit={async (e) => { e.preventDefault(); if (await attempt(() => post('/users', n).then(reload), 'User added.')) setN({ role: 'viewer' }); }}>
        <Fields values={n} onChange={setN} fields={[
          { key: 'username', label: 'User name', required: true },
          { key: 'password', label: 'Password', type: 'password', required: true },
          { key: 'role', label: 'Access', type: 'select', required: true, options: [{ value: 'viewer', label: 'Viewer (read only)' }, { value: 'admin', label: 'Can change everything' }] },
        ]} />
        <footer><span className="spacer" /><button className="primary">Add user</button></footer>
      </form>
    </section>
  );
}

export function BackupPanel({ v, setV }: { v: any; setV: (v: any) => void }) {
  const { data: b, reload } = useData<any>('/backups', { dir: '', list: [] });
  const set = (patch: any, msg = 'Saved.') => { setV({ ...v, ...patch }); attempt(() => put('/settings', patch), msg); };
  return (
    <section className="panel narrow">
      <h3>Backup</h3>
      <label className="confirm"><input type="checkbox" checked={v.backup_auto !== '0' && v.backup_auto !== 0} onChange={(e) => set({ backup_auto: e.target.checked ? '1' : '0' })} /> Save a copy of the database every night</label>
      <label className="confirm"><input type="checkbox" checked={flag(v.backup_files)} onChange={(e) => set({ backup_files: e.target.checked ? '1' : '0' })} /> Also copy the model files</label>
      <p className="muted">Copies are kept in <code>{b.dir}</code>. To keep them on another disk, mount a second dataset there (see the README). The last <input type="number" min="1" step="1" value={v.backup_keep ?? 7} style={{ width: 64 }} aria-label="Copies to keep"
        onChange={(e) => setV({ ...v, backup_keep: e.target.value })} onBlur={() => set({ backup_keep: v.backup_keep })} /> copies are kept.</p>
      <ul className="list">
        {b.list.slice(0, 5).map((x: any) => <li key={x.name}><span>{x.name}</span><span className="muted">{(x.size / 1e6).toFixed(1)} MB</span></li>)}
        {!b.list.length && <li className="muted">No copies yet. The first is made within a minute of the app starting.</li>}
      </ul>
      <footer>
        <button onClick={() => attempt(() => post('/backups').then(reload), 'Backup saved.')}>Back up now</button>
        <a className="button ghost" href="/api/backup">Download the database</a>
      </footer>
    </section>
  );
}

/** Photo, timelapse and measured energy of a finished print. */
export function JobMedia({ job }: { job: any }) {
  if (!job?.id || (!job.snapshot && !job.timelapse && !job.watch_note && job.energy_kwh == null)) return null;
  return (
    <div className="job-media">
      {job.watch_note && <div className="notice warn">{job.watch_note}</div>}
      {job.timelapse ? <video src={`/api/jobs/${job.id}/timelapse.mp4`} controls loop muted playsInline poster={job.snapshot ? `/api/jobs/${job.id}/snapshot.jpg` : undefined} />
        : job.snapshot ? <img src={`/api/jobs/${job.id}/snapshot.jpg`} alt="The print when it ended" /> : null}
      {job.energy_kwh != null && <p className="muted">Measured energy: {job.energy_kwh.toFixed(2)} kWh</p>}
    </div>
  );
}
