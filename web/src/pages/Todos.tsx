import { useEffect, useRef, useState } from 'react';
import { api, attempt, del, dur, grams, notify, post, put, useData } from '../api';
import { Icon } from '../icons';
import { Empty, Finder, finds, FormModal, PageHead } from '../ui';
import type { Field } from '../ui';

interface Step { group: string; text: string; done: boolean }

const FIELDS: Field[] = [
  { key: 'title', label: 'What to do', required: true, full: true },
  { key: 'due_date', label: 'Due', type: 'date' },
  { key: 'details', label: 'Details', type: 'textarea' },
  { key: 'step_lines', label: 'Steps', type: 'textarea', hint: 'One step per line. Start a line with # and a space to make it a heading.' },
];
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Steps as text, one per line, with a "# heading" line where a new group starts. */
function toLines(steps: Step[]) {
  let group = '';
  return steps.flatMap((s) => {
    const head = s.group === group ? [] : [`# ${s.group}`.trim()];
    group = s.group;
    return [...head, oneLine(s.text)];
  }).join('\n');
}
/** The reverse of toLines. A step that is still there keeps its tick. */
function fromLines(lines: string, before: Step[]): Step[] {
  const ticked = before.filter((s) => s.done).map((s) => `${s.group}\n${oneLine(s.text)}`);
  let group = '';
  return lines.split('\n').map(oneLine).filter(Boolean).flatMap((text) => {
    if (/^#( |$)/.test(text)) { group = text.slice(1).trim(); return []; }
    const at = ticked.indexOf(`${group}\n${text}`);
    if (at >= 0) ticked.splice(at, 1);
    return [{ group, text, done: at >= 0 }];
  });
}

// Dates without a time are shown as that day in every time zone.
const noon = (d: string) => new Date(d + 'T12:00:00');
const daysLeft = (d: string) => Math.round((noon(d).getTime() - new Date().setHours(12, 0, 0, 0)) / 86400_000);
function dueText(d: string) {
  const n = daysLeft(d);
  if (n === 0) return 'Today';
  if (n === 1) return 'Tomorrow';
  if (n === -1) return 'Yesterday';
  const date = noon(d);
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(date.getFullYear() !== new Date().getFullYear() && Math.abs(n) > 90 ? { year: 'numeric' } : {}) });
}
const SECTIONS: [string, (t: any) => boolean][] = [
  ['Overdue', (t) => !!t.due_date && daysLeft(t.due_date) < 0],
  ['Next 7 days', (t) => !!t.due_date && daysLeft(t.due_date) >= 0 && daysLeft(t.due_date) <= 7],
  ['Later', (t) => !!t.due_date && daysLeft(t.due_date) > 7],
  ['No date', (t) => !t.due_date],
];

/** What an opened to-do shows: its steps, notes and model. */
function TodoBody({ todo, reload, finish }: { todo: any; reload: () => void; finish: () => void }) {
  const [steps, setSteps] = useState<Step[]>(todo.steps);
  const [notes, setNotes] = useState(todo.notes ?? '');
  const [adding, setAdding] = useState('');
  const [editing, setEditing] = useState(false);
  const groupsOf = (list: Step[]) => [...new Set(list.map((s) => s.group))];
  const current = (list: Step[]) => list.find((s) => !s.done)?.group;
  // Only the group being worked on is open from the start; the next one opens when it is finished.
  const [openGroups, setOpenGroups] = useState<string[]>(() => [current(todo.steps) ?? '']);

  // Saves go out one at a time, so that quick ticks cannot overtake each other.
  const queue = useRef<Promise<any>>(Promise.resolve());
  const waiting = useRef(0);
  useEffect(() => { if (!waiting.current) setSteps(todo.steps); }, [todo]);
  const saveSteps = (next: Step[]) => {
    setSteps(next);
    waiting.current++;
    queue.current = queue.current.then(async () => {
      await attempt(() => put(`/todos/${todo.id}`, { steps: next }));
      if (!--waiting.current) reload();
    });
  };
  const toggle = (i: number) => {
    const next = steps.map((s, k) => (k === i ? { ...s, done: !s.done } : s));
    const group = current(next);
    if (next[i].done && group !== undefined && group !== steps[i].group && next.every((s) => s.group !== steps[i].group || s.done)) setOpenGroups((o) => [...o, group]);
    saveSteps(next);
  };

  const saved = useRef(todo.notes ?? '');
  const latest = useRef(notes);
  latest.current = notes;
  const saveNotes = async () => {
    if (latest.current === saved.current) return;
    const before = saved.current;
    saved.current = latest.current;
    if (await attempt(() => put(`/todos/${todo.id}`, { notes: saved.current }))) reload();
    else saved.current = before;
  };
  // Leaving the page does not always take the focus off the field first.
  useEffect(() => () => { saveNotes(); }, []);

  const groups = groupsOf(steps);
  const total = todo.plates.reduce((a: any, p: any) => ({ hours: a.hours + p.hours, grams: a.grams + p.grams }), { hours: 0, grams: 0 });
  const hasModel = !!todo.file_id || todo.plates.length > 0;
  const step = (s: Step, i: number) => (
    <li key={i} className={'step' + (s.done ? ' done' : '')}>
      <label><input type="checkbox" checked={s.done} onChange={() => toggle(i)} /> <span>{s.text}</span></label>
    </li>
  );
  return (
    <div className="todo-body">
      {groups.map((g) => {
        const rows = <ul className="list">{steps.map((s, i) => s.group === g && step(s, i))}</ul>;
        if (!g) return <div key={g}>{rows}</div>;
        const mine = steps.filter((s) => s.group === g);
        const done = mine.filter((s) => s.done).length;
        const open = openGroups.includes(g);
        return (
          <section key={g}>
            <button type="button" className="todo-group" aria-expanded={open} onClick={() => setOpenGroups(open ? openGroups.filter((x) => x !== g) : [...openGroups, g])}>
              <span className="todo-arrow" aria-hidden="true">›</span><b>{g}</b><small className={done === mine.length ? 'ok-text' : 'muted'}>{done === mine.length ? 'Done' : `${done} of ${mine.length}`}</small>
            </button>
            {open && rows}
          </section>
        );
      })}
      {steps.length > 0 && steps.every((s) => s.done) && !todo.done_at && <p className="todo-finish"><button type="button" className="primary" onClick={finish}><Icon name="check" size={16} /> All steps ticked: mark as done</button></p>}
      <form className="todo-step-add" onSubmit={(e) => {
        e.preventDefault();
        if (!adding.trim()) return;
        const group = groups.at(-1) ?? '';
        setOpenGroups((o) => [...o, group]);
        saveSteps([...steps, { group, text: adding.trim(), done: false }]);
        setAdding('');
      }}>
        <input value={adding} onChange={(e) => setAdding(e.target.value)} maxLength={500} placeholder="Add a step" aria-label="Add a step" />
        {adding.trim() && <button>Add</button>}
      </form>
      {todo.details && !hasModel && <p className="pre todo-details">{todo.details}</p>}
      <label className="todo-notes"><span>Notes</span>
        <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} onBlur={saveNotes} placeholder="What fitted, what was too tight or loose" />
      </label>
      {hasModel && (
        <details className="todo-model">
          <summary>Model and print details{todo.plates.length > 0 && <small className="muted"> {todo.plates.length} plate{todo.plates.length === 1 ? '' : 's'}, {dur(total.hours * 3600)}, {grams(total.grams)}</small>}</summary>
          {todo.details && <p className="pre">{todo.details}</p>}
          {todo.plates.length > 0 && <ul className="list">{todo.plates.map((p: any, i: number) => <li key={i}><span>{p.name}</span><span className="muted">{dur(p.hours * 3600)}, {grams(p.grams)}</span></li>)}</ul>}
          {todo.source && <p className="muted">From {todo.source}</p>}
        </details>
      )}
      <div className="todo-actions">
        {todo.project_id && <a className="button" href={`#/library/project/${todo.project_id}`}>Open project</a>}
        {todo.file_id && <a className="button" href={`/api/files/${todo.file_id}/download`}>Download model</a>}
        <button type="button" onClick={() => setEditing(true)}>Edit or delete</button>
      </div>
      {editing && <FormModal title="Edit to-do" fields={FIELDS} initial={{ title: todo.title, due_date: todo.due_date, details: todo.details, step_lines: toLines(steps) }} onClose={() => setEditing(false)}
        onSave={({ step_lines, ...v }) => put(`/todos/${todo.id}`, { ...v, steps: fromLines(String(step_lines ?? ''), steps) }).then(reload)}
        onDelete={() => del(`/todos/${todo.id}`).then(reload)}>{todo.file_id && <p className="muted">Deleting the to-do leaves its model in the Library.</p>}</FormModal>}
    </div>
  );
}

function TodoRow({ todo, open, linked, onToggle, reload }: { todo: any; open: boolean; linked: boolean; onToggle: () => void; reload: () => void }) {
  // The tick shows at once, and goes back if it could not be saved.
  const [want, setWant] = useState<boolean | null>(null);
  useEffect(() => setWant(null), [todo.done_at]);
  const row = useRef<HTMLLIElement>(null);
  const setDone = async (done: boolean) => {
    setWant(done);
    const ok = await attempt(() => put(`/todos/${todo.id}`, { done }));
    if (!ok) setWant(null);
    if (ok && done && open) onToggle();
    reload();
    if (ok && done) notify(`Done: ${todo.title}`, 'ok', { label: 'Undo', run: () => attempt(() => put(`/todos/${todo.id}`, { done: false })).then(reload) });
  };
  // A to-do opened from a link elsewhere may be far down the list.
  useEffect(() => { if (linked) row.current?.scrollIntoView({ block: 'center' }); }, [linked]);
  const next = todo.steps.find((s: any) => !s.done);
  const ticked = todo.steps.filter((s: any) => s.done).length;
  const overdue = !todo.done_at && todo.due_date && daysLeft(todo.due_date) < 0;
  return (
    <li ref={row} className={'todo' + (open ? ' open' : '') + (todo.done_at ? ' finished' : '')}>
      <div className="todo-row">
        <label className="todo-tick"><input type="checkbox" checked={want ?? !!todo.done_at} disabled={want !== null} onChange={(e) => setDone(e.target.checked)} aria-label={`Done: ${todo.title}`} /></label>
        <button type="button" className="todo-open" aria-expanded={open} onClick={onToggle}>
          {todo.thumb && <img src={`/api/files/${todo.file_id}/thumb`} alt="" loading="lazy" />}
          <span className="todo-text">
            <b>{todo.title}</b>
            {!todo.done_at && next && !open && <small className="muted">Next: {next.text}</small>}
          </span>
          {!todo.done_at && <span className="todo-meta">
            {todo.due_date && <small className={overdue ? 'bad-text' : 'muted'}>{dueText(todo.due_date)}</small>}
            {todo.steps.length > 0 && <small className="muted">{ticked} of {todo.steps.length}</small>}
          </span>}
          <span className="todo-arrow" aria-hidden="true">›</span>
        </button>
      </div>
      {open && <TodoBody todo={todo} reload={reload} finish={() => setDone(true)} />}
    </li>
  );
}

/** The list with its add field, used on the To-dos page and on each project. */
export function TodoList({ todos, reload: load, loaded = true, projectId, openId = 0, onClose }: { todos: any[]; reload: () => void; loaded?: boolean; projectId?: number; openId?: number; onClose?: () => void }) {
  const [open, setOpen] = useState(openId);
  const [showDone, setShowDone] = useState(false);
  const [title, setTitle] = useState('');
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  useEffect(() => { if (openId) { setOpen(openId); setQ(''); } }, [openId]);
  const reload = () => { load(); window.dispatchEvent(new Event('pd-counts')); };
  const toggle = (id: number) => { setOpen(open === id ? 0 : id); onClose?.(); };
  const shown = todos.filter((t) => finds(q, t.title, t.project_name, t.source, t.details, t.notes, ...t.steps.map((s: any) => s.text)));
  const active = shown.filter((t) => !t.done_at);
  const done = shown.filter((t) => t.done_at);
  const sections = SECTIONS.map(([name, test]) => [name, active.filter(test)] as const).filter(([, list]) => list.length);
  const rows = (list: any[]) => <ul className="todos">{list.map((t) => <TodoRow key={t.id} todo={t} open={open === t.id} linked={t.id === openId} onToggle={() => toggle(t.id)} reload={reload} />)}</ul>;
  const doneOpen = showDone || !!q || done.some((t) => t.id === open);
  return (
    <div className="todo-list">
      <form className="todo-add" onSubmit={async (e) => {
        e.preventDefault();
        if (!title.trim() || busy) return;
        setBusy(true);
        if (await attempt(() => post('/todos', { title, due_date: date, project_id: projectId }))) { setTitle(''); setDate(''); setQ(''); reload(); }
        setBusy(false);
      }}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder="Add a to-do" aria-label="Add a to-do" />
        {title.trim() && <label className="inline"><span className="muted">Due</span><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>}
        <button className="primary" disabled={!title.trim() || busy}>Add</button>
      </form>
      {(todos.length > 8 || q) && <Finder value={q} onChange={setQ} placeholder="Search to-dos" />}
      {q && !shown.length && <Empty>No to-do matches.</Empty>}
      {loaded && !q && !active.length && <Empty>{done.length ? 'All done.' : 'Nothing to do yet.'}</Empty>}
      {sections.map(([name, list]) => (
        <section key={name}>
          {(sections.length > 1 || name !== 'No date') && <h2 className={'section' + (name === 'Overdue' ? ' bad-text' : '')}>{name}</h2>}
          {rows(list)}
        </section>
      ))}
      {done.length > 0 && (
        <section>
          <button type="button" className="ghost todo-done" aria-expanded={doneOpen} onClick={() => { setShowDone(!doneOpen); if (done.some((t) => t.id === open)) setOpen(0); }}><span className="todo-arrow" aria-hidden="true">›</span>Done ({done.length})</button>
          {doneOpen && rows(done)}
        </section>
      )}
    </div>
  );
}

export function Todos({ id }: { id: number }) {
  const { data: todos, reload, loaded } = useData<any[]>('/todos', []);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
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
        <input ref={input} type="file" hidden accept=".zip" onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ''; }} />
      </PageHead>
      <TodoList todos={todos} reload={reload} loaded={loaded} openId={id} onClose={() => { if (id) location.hash = '#/todo'; }} />
    </>
  );
}
