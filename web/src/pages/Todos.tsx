import { useEffect, useRef, useState } from 'react';
import { api, attempt, day, del, dur, grams, notify, post, put, useData } from '../api';
import { Badge, Bar, Empty, Finder, finds, FormModal, Modal, PageHead, Tabs } from '../ui';
import type { Field } from '../ui';

const FIELDS: Field[] = [
  { key: 'title', label: 'What to do', required: true, full: true },
  { key: 'due_date', label: 'Due', type: 'date' },
  { key: 'details', label: 'Details', type: 'textarea' },
  { key: 'step_lines', label: 'Steps', type: 'textarea', hint: 'One step per line' },
];
// Dates without a time are shown as that day in every time zone.
const due = (d: string) => day(d + 'T12:00:00');
const daysLeft = (d: string) => Math.round((Date.parse(d + 'T12:00:00') - new Date().setHours(12, 0, 0, 0)) / 86400_000);

function Due({ todo }: { todo: any }) {
  if (todo.done_at) return <Badge kind="ok">Done</Badge>;
  if (!todo.due_date) return null;
  const n = daysLeft(todo.due_date);
  return <Badge kind={n < 0 ? 'bad' : n <= 7 ? 'warn' : 'muted'}>{n < 0 ? 'Overdue' : 'Due'} {due(todo.due_date)}</Badge>;
}

function TodoModal({ todo, onClose, reload }: { todo: any; onClose: () => void; reload: () => void }) {
  const [steps, setSteps] = useState<any[]>(todo.steps);
  const [notes, setNotes] = useState(todo.notes ?? '');
  const groups = [...new Set(steps.map((s) => s.group))];
  const total = todo.plates.reduce((a: any, p: any) => ({ hours: a.hours + p.hours, grams: a.grams + p.grams }), { hours: 0, grams: 0 });
  const save = (body: any) => attempt(() => put(`/todos/${todo.id}`, body).then(reload));
  const toggle = async (i: number) => {
    const next = steps.map((s, k) => (k === i ? { ...s, done: !s.done } : s));
    setSteps(next);
    if (!(await save({ steps: next }))) setSteps(steps);
  };
  const saveNotes = () => notes !== (todo.notes ?? '') && save({ notes });
  return (
    <Modal title={todo.title} onClose={() => { saveNotes(); onClose(); }} wide>
      <p><Due todo={todo} />{todo.project_id && <a href={`#/library/project/${todo.project_id}`}>{todo.project_name}</a>} {todo.source && <Badge kind="muted">{todo.source}</Badge>}</p>
      <div className="grid two">
        <div className="todo-steps">
          {groups.map((g) => (
            <section key={g}>
              {g && <h3>{g}</h3>}
              <ul className="list">
                {steps.map((s, i) => s.group === g && (
                  <li key={i} className={'step' + (s.done ? ' done' : '')}>
                    <label><input type="checkbox" checked={s.done} onChange={() => toggle(i)} /> <span>{s.text}</span></label>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          <h3>Your notes</h3>
          <textarea rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} onBlur={saveNotes} aria-label="Your notes" placeholder="What fitted, what was too tight or loose, and by how much" />
        </div>
        <div>
          {todo.thumb && <img className="todo-thumb" src={`/api/files/${todo.file_id}/thumb`} alt="" />}
          {todo.file_id && <p><a className="button" href={`/api/files/${todo.file_id}/download`}>Download model</a></p>}
          {todo.plates.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Plate</th><th className="num">Time</th><th className="num">Filament</th></tr></thead>
                <tbody>
                  {todo.plates.map((p: any, i: number) => <tr key={i}><td>{p.name}</td><td className="num">{dur(p.hours * 3600)}</td><td className="num">{grams(p.grams)}</td></tr>)}
                  {todo.plates.length > 1 && <tr><td><b>All plates</b></td><td className="num"><b>{dur(total.hours * 3600)}</b></td><td className="num"><b>{grams(total.grams)}</b></td></tr>}
                </tbody>
              </table>
            </div>
          )}
          {todo.details && <p className="pre">{todo.details}</p>}
        </div>
      </div>
      <footer className="row">
        <button className="danger ghost" onClick={async () => confirm('Delete this to-do? This cannot be undone. Its model stays in the Library.') && (await attempt(() => del(`/todos/${todo.id}`).then(reload))) && onClose()}>Delete</button>
        <button className="primary" onClick={async () => (await save({ notes, done: !todo.done_at })) && onClose()}>{todo.done_at ? 'Open again' : 'Mark done'}</button>
      </footer>
    </Modal>
  );
}

export function Todos({ id }: { id: number }) {
  const { data: todos, reload, loaded } = useData<any[]>('/todos', []);
  const [open, setOpen] = useState(id);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState('open');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => setOpen(id), [id]);
  const todo = todos.find((t) => t.id === open);
  const [q, setQ] = useState('');
  const inTab = todos.filter((t) => !!t.done_at === (tab === 'done'));
  const shown = inTab.filter((t) => finds(q, t.title, t.project_name, t.source, t.details, t.notes, ...t.steps.map((s: any) => s.text)));
  const close = () => { setOpen(0); if (id) location.hash = '#/todo'; };
  const upload = async (file?: File) => {
    if (!file) return;
    const form = new FormData();
    form.append('file', file);
    setBusy(true);
    await attempt(() => api('/todos/import', { method: 'POST', body: form }).then((r) => notify(`${r.added} to-do${r.added === 1 ? '' : 's'} added, ${r.updated} updated.`)));
    setBusy(false);
    reload();
  };
  return (
    <>
      <PageHead title="To-dos">
        <button className="ghost" disabled={busy} onClick={() => input.current?.click()}>{busy ? 'Importing…' : 'Import batch'}</button>
        <button className="primary" onClick={() => setAdding(true)}>Add to-do</button>
        <input ref={input} type="file" hidden accept=".zip" onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ''; }} />
      </PageHead>
      <Tabs tabs={[['open', `Open (${todos.filter((t) => !t.done_at).length})`], ['done', `Done (${todos.filter((t) => t.done_at).length})`]]} value={tab} onChange={setTab} />
      {inTab.length > 0 && <Finder value={q} onChange={setQ} placeholder="Search to-do, project or step" />}
      {inTab.length > 0 && !shown.length && <Empty>No to-do matches.</Empty>}
      {loaded && !inTab.length && <Empty>{tab === 'done' ? 'Finished to-dos will appear here.' : <>Nothing to do. Add a to-do, or import a <code>.todo.zip</code> batch file.</>}</Empty>}
      <div className="grid files">
        {shown.map((t) => {
          const done = t.steps.filter((s: any) => s.done).length;
          return (
            <button className="card file" key={t.id} onClick={() => setOpen(t.id)}>
              {t.thumb ? <img src={`/api/files/${t.file_id}/thumb`} alt="" loading="lazy" /> : null}
              <b title={t.title}>{t.title}</b>
              {t.project_name && <small className="muted">{t.project_name}</small>}
              {t.steps.length > 0 && <><small className="muted">{done} of {t.steps.length} steps</small><Bar value={(done / t.steps.length) * 100} /></>}
              <div><Due todo={t} />{t.source && <Badge kind="muted">{t.source}</Badge>}</div>
            </button>
          );
        })}
      </div>
      {todo && <TodoModal key={todo.id} todo={todo} onClose={close} reload={reload} />}
      {adding && <FormModal title="Add to-do" fields={FIELDS} initial={{}} onClose={() => setAdding(false)}
        onSave={({ step_lines, ...v }) => post('/todos', { ...v, steps: String(step_lines ?? '').split('\n').map((s) => ({ text: s })) }).then(reload)} />}
    </>
  );
}
