import { useState } from 'react';
import { useData, post, put, del, attempt, money, day } from '../api';
import { Badge, Empty, FormModal, PageHead, Tabs } from '../ui';
import type { Field } from '../ui';

const PART_FIELDS: Field[] = [
  { key: 'name', label: 'Name', required: true, placeholder: '0.4 mm hardened nozzle' },
  { key: 'category', label: 'Category', placeholder: 'Nozzles' },
  { key: 'qty', label: 'In stock', type: 'number' },
  { key: 'min_qty', label: 'Warn when at or below', type: 'number' },
  { key: 'price', label: 'Price each', type: 'number' },
  { key: 'location', label: 'Storage location' },
  { key: 'compatible', label: 'Fits', placeholder: 'P1S, X1C' },
  { key: 'notes', label: 'Notes', type: 'textarea' },
];

function dueText(t: any) {
  const parts: string[] = [];
  if (t.hours_left !== null) parts.push(t.hours_left <= 0 ? `${Math.round(-t.hours_left)} print hours overdue` : `in ${Math.round(t.hours_left)} print hours`);
  if (t.days_left !== null) parts.push(t.days_left <= 0 ? `${Math.round(-t.days_left)} days overdue` : `in ${Math.round(t.days_left)} days`);
  return parts.join(' or ') || 'No interval set';
}

export function Maintenance() {
  const { data: tasks, reload: reloadTasks, loaded } = useData<any[]>('/maintenance', []);
  const { data: log, reload: reloadLog } = useData<any[]>('/maintenance/log', []);
  const { data: parts, reload: reloadParts } = useData<any[]>('/parts', []);
  const { data: printers } = useData<any[]>('/printers', []);
  const [tab, setTab] = useState('tasks');
  const [task, setTask] = useState<any>(null);
  const [done, setDone] = useState<any>(null);
  const [part, setPart] = useState<any>(null);
  const all = () => { reloadTasks(); reloadLog(); reloadParts(); };
  const printerOpts = printers.map((p) => ({ value: p.id, label: p.name }));
  const partOpts = parts.map((p) => ({ value: p.id, label: `${p.name} (${p.qty} in stock)` }));
  const taskFields: Field[] = [
    { key: 'printer_id', label: 'Printer', type: 'select', required: true, options: printerOpts },
    { key: 'name', label: 'Task', required: true, placeholder: 'Lubricate lead screws' },
    { key: 'interval_hours', label: 'Every (print hours)', type: 'number' },
    { key: 'interval_days', label: 'Every (days)', type: 'number', hint: 'With both set, the task is due at whichever comes first.' },
    { key: 'notes', label: 'Notes', type: 'textarea' },
  ];
  const logFields: Field[] = [
    ...(done?.task_id ? [] : [{ key: 'printer_id', label: 'Printer', type: 'select', required: true, options: printerOpts } as Field, { key: 'title', label: 'What was done', required: true } as Field]),
    { key: 'part_id', label: 'Spare part used', type: 'select', options: partOpts },
    { key: 'part_qty', label: 'Quantity used', type: 'number' },
    { key: 'cost', label: 'Other cost', type: 'number' },
    { key: 'notes', label: 'Notes', type: 'textarea' },
  ];
  return (
    <>
      <PageHead title="Maintenance">
        {tab === 'tasks' && <button className="primary" disabled={!printers.length} onClick={() => setTask({ printer_id: printers[0]?.id })}>Add task</button>}
        {tab === 'log' && <button className="primary" disabled={!printers.length} onClick={() => setDone({ printer_id: printers[0]?.id, part_qty: 1 })}>Log maintenance</button>}
        {tab === 'parts' && <button className="primary" onClick={() => setPart({ qty: 1, min_qty: 0, price: 0 })}>Add part</button>}
      </PageHead>
      <Tabs value={tab} onChange={setTab} tabs={[['tasks', 'Schedule'], ['log', 'Log'], ['parts', 'Spare parts']]} />
      {tab === 'tasks' && (
        <>
          {loaded && !printers.length && <Empty>Add a printer first, then set up its maintenance schedule here.</Empty>}
          {printers.map((p) => {
            const mine = tasks.filter((t) => t.printer_id === p.id);
            return (
              <section className="panel" key={p.id}>
                <div className="row"><h3>{p.name} <small className="muted">· {Math.round(p.print_hours)} print hours</small></h3>
                  <button className="ghost small" onClick={() => attempt(() => post('/maintenance/defaults', { printer_id: p.id }).then(reloadTasks), 'Standard tasks added. Adjust the intervals to match your printer’s manual.')}>Add standard tasks</button></div>
                {!mine.length && <p className="muted">No tasks yet.</p>}
                <ul className="list">
                  {mine.map((t) => (
                    <li key={t.id}>
                      <span className="grow"><b>{t.name}</b><br /><small className="muted">{dueText(t)}{t.last_done_at ? ` · last done ${day(t.last_done_at)}` : ''}</small></span>
                      {t.due && <Badge kind="warn">Due</Badge>}
                      <button className="ghost small" onClick={() => setTask(t)}>Edit</button>
                      <button className="small" onClick={() => setDone({ task_id: t.id, title: t.name, part_qty: 1 })}>Mark done</button>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </>
      )}
      {tab === 'log' && (
        <>
          {!log.length && <Empty>Completed maintenance appears here.</Empty>}
          {log.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Date</th><th>Printer</th><th>Work</th><th>Part used</th><th className="num">At print hours</th><th className="num">Cost</th><th /></tr></thead>
                <tbody>
                  {log.map((l) => (
                    <tr key={l.id}>
                      <td>{day(l.done_at)}</td><td>{l.printer_name}</td><td><b>{l.title}</b>{l.notes && <><br /><small className="muted">{l.notes}</small></>}</td>
                      <td>{l.part_name ? `${l.part_qty} × ${l.part_name}` : ''}</td><td className="num">{Math.round(l.print_hours)}</td><td className="num">{l.cost ? money(l.cost) : ''}</td>
                      <td><button className="icon" aria-label="Delete entry" onClick={() => confirm('Delete this log entry?') && attempt(() => del(`/maintenance/log/${l.id}`).then(reloadLog))}>✕</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      {tab === 'parts' && (
        <>
          {!parts.length && <Empty>Keep track of nozzles, build plates, PTFE tubes, filters and other spares.</Empty>}
          {parts.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Part</th><th>Category</th><th>Fits</th><th>Location</th><th className="num">In stock</th><th className="num">Price each</th></tr></thead>
                <tbody>
                  {parts.map((p) => (
                    <tr key={p.id} className="click" onClick={() => setPart(p)}>
                      <td><b>{p.name}</b></td><td>{p.category}</td><td>{p.compatible}</td><td>{p.location}</td>
                      <td className="num">{p.qty} {p.min_qty > 0 && p.qty <= p.min_qty && <Badge kind="bad">Low</Badge>}</td><td className="num">{money(p.price)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      {task && (
        <FormModal title={task.id ? 'Edit task' : 'Add task'} fields={taskFields} initial={task} onClose={() => setTask(null)}
          onSave={(v) => (task.id ? put(`/maintenance/${task.id}`, v) : post('/maintenance', v)).then(reloadTasks)}
          onDelete={task.id ? () => del(`/maintenance/${task.id}`).then(reloadTasks) : undefined} />
      )}
      {done && <FormModal title={done.task_id ? `Done: ${done.title}` : 'Log maintenance'} saveLabel="Log it" fields={logFields} initial={done} onClose={() => setDone(null)} onSave={(v) => post('/maintenance/log', v).then(all)} />}
      {part && (
        <FormModal title={part.id ? 'Edit part' : 'Add part'} fields={PART_FIELDS} initial={part} onClose={() => setPart(null)}
          onSave={(v) => (part.id ? put(`/parts/${part.id}`, v) : post('/parts', v)).then(reloadParts)}
          onDelete={part.id ? () => del(`/parts/${part.id}`).then(reloadParts) : undefined} />
      )}
    </>
  );
}
