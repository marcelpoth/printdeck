import { useEffect, useState } from 'react';
import { useData, api, post, put, del, attempt, notify, money, day, dur } from '../api';
import { Empty, Fields, FormModal, Modal, PageHead, Status, STATUS_LABEL, Tabs } from '../ui';
import type { Field } from '../ui';
import { OrderExtras, QuoteTab } from './More';

const STATUSES = ['quote', 'accepted', 'in_progress', 'done', 'delivered', 'cancelled'];
const CUSTOMER_FIELDS: Field[] = [
  { key: 'name', label: 'Name', required: true, full: true }, { key: 'email', label: 'Email' }, { key: 'phone', label: 'Phone' },
  { key: 'address', label: 'Address', type: 'textarea' }, { key: 'notes', label: 'Notes', type: 'textarea' },
];

function OrderModal({ id, customers, onClose, reload }: { id: number | null; customers: any[]; onClose: () => void; reload: () => void }) {
  const { data: settings } = useData<any>('/settings', {});
  const { data: files } = useData<any[]>('/files', []);
  const printable = files.filter((f) => f.printable);
  const [v, setV] = useState<any>(null);
  const [items, setItems] = useState<any[]>([{ description: '', qty: 1, unit_price: 0 }]);
  const [jobs, setJobs] = useState<any[]>([]);
  useEffect(() => {
    if (!id) return setV({ status: 'quote', title: '' });
    api(`/orders/${id}`).then((o) => { setV(o); setItems(o.items); setJobs(o.jobs); });
  }, [id]);
  if (!v) return null;
  const setItem = (i: number, patch: any) => setItems(items.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  const subtotal = items.reduce((a, i) => a + (Number(i.qty) || 0) * (Number(i.unit_price) || 0), 0);
  const vatRate = Number(v.vat_rate ?? settings.vat_rate ?? 0);
  const cost = jobs.reduce((a, j) => a + j.total_cost, 0);
  const suggested = cost * (1 + Number(settings.markup_pct || 0) / 100);
  const save = () => attempt(() => (id ? put(`/orders/${id}`, { ...v, items }) : post('/orders', { ...v, items })).then(reload)).then((ok) => ok && onClose());
  return (
    <Modal title={id ? `Order ${v.number}` : 'New order'} onClose={onClose} wide>
      <form onSubmit={(e) => { e.preventDefault(); save(); }}>
        <Fields values={v} onChange={setV} fields={[
          { key: 'title', label: 'Title', required: true },
          { key: 'customer_id', label: 'Customer', type: 'select', options: customers.map((c) => ({ value: c.id, label: c.name })) },
          { key: 'status', label: 'Status', type: 'select', required: true, options: STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] })) },
          { key: 'due_date', label: 'Due date', type: 'date' },
          { key: 'vat_rate', label: 'VAT (%)', type: 'number', placeholder: String(settings.vat_rate ?? '') },
          { key: 'notes', label: 'Notes', type: 'textarea' },
        ]} />
        <h4>Items <small className="muted">(prices excluding VAT)</small></h4>
        {items.map((it, i) => (
          <div className="item-row" key={i}>
            <input value={it.description} onChange={(e) => setItem(i, { description: e.target.value })} placeholder="Description" aria-label="Description" />
            <select value={it.file_id ? `${it.file_id}${it.plate ? `:${it.plate}` : ''}` : ''} aria-label="File to print" title="File to print for this item"
              onChange={(e) => { const [fileId, plate] = e.target.value.split(':').map(Number); const f = printable.find((x) => x.id === fileId); setItem(i, { file_id: f?.id ?? null, plate: plate || null, description: it.description || (f ? f.name.replace(/(\.gcode)?\.3mf$/i, '') : '') }); }}>
              <option value="">No file</option>
              {printable.flatMap((f) => (f.plates.length < 2 ? [<option key={f.id} value={f.id}>{f.name}</option>] : [
                <option key={f.id} value={f.id}>{f.name}, all {f.plates.length} plates</option>,
                ...f.plates.map((p: any) => <option key={`${f.id}:${p.index}`} value={`${f.id}:${p.index}`}>{f.name}, only plate {p.index}</option>),
              ]))}
            </select>
            <input type="number" step="any" value={it.qty} onChange={(e) => setItem(i, { qty: e.target.value })} aria-label="Quantity" />
            <input type="number" step="any" value={it.unit_price} onChange={(e) => setItem(i, { unit_price: e.target.value })} aria-label="Unit price" />
            <span className="num">{money((Number(it.qty) || 0) * (Number(it.unit_price) || 0))}</span>
            <button type="button" className="icon" onClick={() => setItems(items.filter((_, n) => n !== i))} aria-label="Remove item">✕</button>
          </div>
        ))}
        <button type="button" className="ghost small" onClick={() => setItems([...items, { description: '', qty: 1, unit_price: 0 }])}>+ Add item</button>
        <dl className="facts totals">
          <dt>Subtotal</dt><dd>{money(subtotal)}</dd>
          <dt>VAT {vatRate}%</dt><dd>{money((subtotal * vatRate) / 100)}</dd>
          <dt><b>Total</b></dt><dd><b>{money(subtotal * (1 + vatRate / 100))}</b></dd>
          {id ? <><dt>Print cost</dt><dd>{money(cost)} <small className="muted">from {jobs.length} linked print{jobs.length === 1 ? '' : 's'}</small></dd>
            <dt>Margin</dt><dd className={subtotal - cost < 0 ? 'bad-text' : ''}>{money(subtotal - cost)}{subtotal > 0 ? ` (${Math.round(((subtotal - cost) / subtotal) * 100)}%)` : ''}</dd>
            {cost > 0 && <><dt>Suggested price</dt><dd>{money(suggested)} <small className="muted">cost + {settings.markup_pct}% markup</small></dd></>}</> : null}
        </dl>
        {jobs.length > 0 && (
          <>
            <h4>Linked prints</h4>
            <ul className="list">{jobs.map((j) => <li key={j.id}><span className="grow">{j.name} <small className="muted">· {j.printer_name ?? 'no printer'} · {dur(j.duration_s)}</small></span><span>{money(j.total_cost)}</span><Status value={j.status} /></li>)}</ul>
          </>
        )}
        {id ? <OrderExtras order={v} onChange={(p) => setV({ ...v, ...p })} /> : null}
        {id ? <p className="muted">Choose a file on an item and use “Queue the prints” to add everything the order still needs to the queue. The order is marked in progress when a print starts and done when all have succeeded.</p> : null}
        <footer>
          {id && <button type="button" className="danger ghost" onClick={() => confirm('Delete this order?') && attempt(() => del(`/orders/${id}`).then(reload)).then((ok) => ok && onClose())}>Delete</button>}
          {id && items.some((i) => i.file_id) && (
            <button type="button" onClick={() => attempt(async () => {
              await put(`/orders/${id}`, { ...v, items });
              const r = await post(`/orders/${id}/queue`);
              notify(r.added ? `${r.added} print${r.added === 1 ? '' : 's'} added to the queue.` : 'Everything this order needs is already queued or printed.');
              const o = await api(`/orders/${id}`);
              setV(o); setItems(o.items); setJobs(o.jobs);
              reload();
            })}>Queue the prints</button>
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button className="primary">Save</button>
        </footer>
      </form>
    </Modal>
  );
}

export function Orders({ id }: { id?: number }) {
  const { data: orders, reload, loaded } = useData<any[]>('/orders', []);
  const { data: customers, reload: reloadCustomers } = useData<any[]>('/customers', []);
  const [tab, setTab] = useState('orders');
  const [open, setOpen] = useState<number | null | undefined>(id || undefined);
  const [customer, setCustomer] = useState<any>(null);
  return (
    <>
      <PageHead title="Orders">
        {tab === 'customers' ? null : <button className="primary" onClick={() => setOpen(null)}>New order</button>}
        {tab !== 'customers' ? null : <button className="primary" onClick={() => setCustomer({})}>Add customer</button>}
      </PageHead>
      <Tabs value={tab} onChange={setTab} tabs={[['orders', 'Orders and quotes'], ['quote', 'Price calculator'], ['customers', 'Customers']]} />
      {tab === 'quote' ? <QuoteTab onCreated={(id) => { reload(); setTab('orders'); setOpen(id); }} /> : tab === 'orders' ? (
        <>
          {loaded && !orders.length && <Empty>No orders yet. Create a quote or order, then link prints to it to see what it really cost you.</Empty>}
          {orders.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead><tr><th>No.</th><th>Title</th><th>Customer</th><th>Due</th><th className="num">Price ex. VAT</th><th className="num">Print cost</th><th className="num">Margin</th><th>Status</th></tr></thead>
                <tbody>
                  {orders.map((o) => (
                    <tr key={o.id} className="click" onClick={() => setOpen(o.id)}>
                      <td>{o.number}</td><td><b>{o.title}</b></td><td>{o.customer_name}</td><td>{day(o.due_date)}</td>
                      <td className="num">{money(o.subtotal)}</td><td className="num">{money(o.cost)}</td>
                      <td className={'num' + (o.subtotal - o.cost < 0 ? ' bad-text' : '')}>{money(o.subtotal - o.cost)}</td><td><Status value={o.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <>
          {!customers.length && <Empty>No customers yet.</Empty>}
          {customers.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>Orders</th></tr></thead>
                <tbody>{customers.map((c) => <tr key={c.id} className="click" onClick={() => setCustomer(c)}><td><b>{c.name}</b></td><td>{c.email}</td><td>{c.phone}</td><td>{orders.filter((o) => o.customer_id === c.id).length}</td></tr>)}</tbody>
              </table>
            </div>
          )}
        </>
      )}
      {open !== undefined && <OrderModal id={open} customers={customers} onClose={() => setOpen(undefined)} reload={reload} />}
      {customer && (
        <FormModal title={customer.id ? 'Edit customer' : 'Add customer'} fields={CUSTOMER_FIELDS} initial={customer} onClose={() => setCustomer(null)}
          onSave={(v) => (customer.id ? put(`/customers/${customer.id}`, v) : post('/customers', v)).then(reloadCustomers)}
          onDelete={customer.id ? () => del(`/customers/${customer.id}`).then(() => { reloadCustomers(); reload(); }) : undefined} />
      )}
    </>
  );
}
