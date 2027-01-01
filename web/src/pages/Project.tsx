import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { api, attempt, bytes, day, dayTime, del, dur, grams, money, notify, post, put, useData, usePrinterStates } from '../api';
import { Badge, Bar, Empty, Fields, FormModal, Modal, PageHead, Status, Swatch, Tabs } from '../ui';
import { FilamentPicker, mergeFilaments, PlatePicker } from './Plates';
import { uploadFiles } from './Library';
import { PROJECT_FIELDS, STAGE_KIND, STAGE_LABEL } from './projectFields';

const StlViewer = lazy(() => import('./StlViewer'));
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const plateName = (i: any) => (i.plate_count > 1 ? `${i.name}, plate ${i.plate}` : i.name);

// ---------- One file and its versions ----------
function FileModal({ file, projects, onClose, reload }: { file: any; projects: any[]; onClose: () => void; reload: () => void }) {
  const { data: printers } = useData<any[]>('/printers', []);
  const { data: orders } = useData<any[]>('/orders', []);
  const [v, setV] = useState<any>({ name: file.name, project_id: file.project_id, notes: file.notes });
  const [q, setQ] = useState<any>({ copies: 1 });
  const [note, setNote] = useState('');
  const [plates, setPlates] = useState<number[]>(file.plates.map((p: any) => p.index));
  const [choice, setChoice] = useState<any>({});
  const filaments = mergeFilaments(file.plates.filter((p: any) => plates.includes(p.index)));
  const copies = Math.min(Math.max(Math.floor(Number(q.copies)) || 1, 1), 50);
  const prints = plates.length * copies;
  const queue = () => attempt(async () => {
    const r = await post('/jobs', { ...q, copies, plates, file_id: file.id, filament_choice: choice });
    notify(r.ids.length === 1 ? 'Added to the queue.' : `${r.ids.length} prints added to the queue.`);
  });
  const save = async () => {
    let moved: number | null = null;
    const ok = await attempt(() => put(`/files/${file.id}`, v).then((r) => { moved = r.project_id; }), 'Saved.');
    if (!ok) return;
    onClose();
    if (moved !== file.project_id) location.hash = `#/library/project/${moved}`;
    else reload();
  };
  return (
    <Modal title={file.name} onClose={onClose} wide>
      <div className="grid two">
        <div>
          {file.kind === 'stl' ? <Suspense fallback={<div className="viewer" />}><StlViewer url={`/api/files/${file.id}/download`} /></Suspense>
            : file.thumb ? <img className="preview" src={`/api/files/${file.id}/thumb`} alt="" /> : <div className="viewer"><span className="muted">No preview for this file type</span></div>}
          <p className="muted">{file.kind.toUpperCase()} · {bytes(file.size)} · added {day(file.created_at)}</p>
          {file.plates.map((p: any) => (
            <div key={p.index} className="plate">
              <b>Plate {p.index}</b> <span className="muted">{dur(p.prediction_s)} · {grams(p.weight_g)}</span>
              <div>{p.filaments.map((f: any) => <span key={f.id} className="chip"><Swatch color={f.color} /> {f.type} {grams(f.used_g)}</span>)}</div>
            </div>
          ))}
        </div>
        <div>
          <Fields values={v} onChange={setV} fields={[
            { key: 'name', label: 'Name', required: true, full: true },
            { key: 'project_id', label: 'Project', type: 'select', required: true, options: [...projects.map((p) => ({ value: p.id, label: p.name })), { value: 'new', label: 'A new project of its own' }], full: true },
            { key: 'notes', label: 'Notes', type: 'textarea' },
          ]} />
          <footer>
            <span className="spacer" />
            <a className="button ghost" href={`/api/files/${file.id}/download`}>Download</a>
            <button className="primary" onClick={save}>Save</button>
          </footer>
          <div className="subpanel">
            <h4>Versions</h4>
            <ul className="list">
              {file.versions.map((x: any) => (
                <li key={x.id} className="version">
                  <span className="grow"><b>Version {x.version}</b> {x.is_current && <Badge kind="ok">In use</Badge>}<br />
                    <small className="muted">{day(x.created_at)} · printed {x.printed}×{x.name !== file.name ? ` · ${x.name}` : ''}</small>
                    <input defaultValue={x.version_note ?? ''} placeholder="What changed" aria-label={`What changed in version ${x.version}`}
                      onBlur={(e) => e.target.value !== (x.version_note ?? '') && attempt(() => put(`/files/${x.id}`, { version_note: e.target.value }).then(reload), 'Note saved.')} /></span>
                  {!x.is_current && <button className="small" onClick={() => attempt(() => post(`/files/${x.id}/current`).then(reload), `Version ${x.version} is now in use.`).then((ok) => ok && onClose())}>Use this</button>}
                  <a className="button ghost" href={`/api/files/${x.id}/download`} aria-label={`Download version ${x.version}`}>↓</a>
                  <button className="icon" aria-label={`Delete version ${x.version}`} onClick={() => confirm(file.versions.length > 1 ? `Delete version ${x.version}? This cannot be undone.` : `Delete ${x.name} from the library? This cannot be undone.`) && attempt(() => del(`/files/${x.id}`)).then((ok) => { if (!ok) return; onClose(); reload(); })}>✕</button>
                </li>
              ))}
            </ul>
            <div className="row">
              <input className="grow" value={note} onChange={(e) => setNote(e.target.value)} placeholder="What changed (optional)" aria-label="What changed in the new version" />
              <label className="button">Upload a new version<input type="file" hidden onChange={(e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                const form = new FormData();
                form.append('note', note);
                form.append('file', f);
                attempt(() => api(`/files/${file.id}/version`, { method: 'POST', body: form }).then(reload), 'New version added.').then((ok) => ok && onClose());
              }} /></label>
            </div>
          </div>
          {file.printable ? (
            <div className="subpanel">
              <h4>Print single plates</h4>
              <p className="muted">These prints do not count towards a complete print or the stock.</p>
              {file.plates.length > 1 && <PlatePicker file={file} value={plates} onChange={setPlates} />}
              <Fields values={q} onChange={setQ} fields={[
                { key: 'copies', label: file.plates.length > 1 ? 'Copies of each plate' : 'Copies', type: 'number', step: '1' },
                { key: 'printer_id', label: 'Printer', type: 'select', options: printers.map((p) => ({ value: p.id, label: p.name })) },
                { key: 'order_id', label: 'Order', type: 'select', options: orders.map((o) => ({ value: o.id, label: `${o.number} ${o.title}` })) },
              ]} />
              {filaments.length > 0 && <><h4>Filament</h4><FilamentPicker filaments={filaments} value={choice} onChange={setChoice} printerId={Number(q.printer_id) || null} copies={copies} /></>}
              <footer><span className="spacer" /><button disabled={!plates.length} onClick={queue}>{prints > 1 ? `Add ${prints} prints to queue` : 'Add to queue'}</button></footer>
            </div>
          ) : (
            <p className="muted subpanel">To print this from PrintDeck, slice it in Bambu Studio or OrcaSlicer and upload the exported <code>.gcode.3mf</code> (File → Export → Export plate sliced file) to this project.</p>
          )}
        </div>
      </div>
    </Modal>
  );
}

// ---------- What one complete print is ----------
function SetModal({ set, project, onClose, reload }: { set: any; project: any; onClose: () => void; reload: () => void }) {
  const { data: stock } = useData<any[]>('/parts', []);
  const all = project.files.filter((f: any) => f.printable).flatMap((f: any) => f.plates.map((p: any) => ({ file_root: f.version_of ?? f.id, file_id: f.id, plate: p.index, plate_count: f.plates.length, name: f.name.replace(/(\.gcode)?\.3mf$/i, ''), hours: p.prediction_s / 3600, grams: p.weight_g })));
  const [v, setV] = useState<any>({ name: set.name ?? '', price: set.price ?? '', stock: set.stock ?? 0 });
  const [auto, setAuto] = useState<boolean>(set.id ? set.auto : false);
  const [items, setItems] = useState<Record<string, any>>(() => Object.fromEntries((set.items ?? []).map((i: any) => [`${i.file_root}:${i.plate}`, { qty: i.qty, pieces: i.pieces }])));
  const [parts, setParts] = useState<any[]>(set.parts ?? []);
  const key = (p: any) => `${p.file_root}:${p.plate}`;
  const change = (k: string, patch: any) => setItems({ ...items, [k]: { ...items[k], ...patch } });
  const save = async () => {
    const body = {
      ...v, parts: parts.filter((p) => p.part_id).map((p) => ({ part_id: Number(p.part_id), qty: p.qty })),
      ...(auto ? { auto: true } : { items: all.filter((p: any) => items[key(p)]).map((p: any) => ({ file_root: p.file_root, plate: p.plate, ...items[key(p)] })) }),
    };
    if (await attempt(() => (set.id ? put(`/sets/${set.id}`, body) : post(`/projects/${project.id}/sets`, body)).then(reload), 'Saved.')) onClose();
  };
  return (
    <Modal title={set.id ? `Edit “${set.name}”` : 'New complete print'} onClose={onClose} wide>
      <form onSubmit={(e) => { e.preventDefault(); save(); }}>
        <Fields values={v} onChange={setV} fields={[
          { key: 'name', label: 'Name', required: true, full: true, placeholder: 'Full kit, spare ring…' },
          { key: 'price', label: 'Selling price, excluding VAT', type: 'number' },
          { key: 'stock', label: 'Finished ones in stock', type: 'number', step: '1', hint: 'Counted by PrintDeck. Correct it here after a count.' },
        ]} />
        <h4>Plates it takes</h4>
        <label className="inline"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Every plate in the project, also those added later</label>
        {!auto && !all.length && <p className="muted">Add a sliced <code>.gcode.3mf</code> file to the project first.</p>}
        {!auto && all.length > 0 && (
          <div className="table-wrap set-plates">
            <table className="cards">
              <thead><tr><th>Plate</th><th className="num">Needed for one</th><th className="num">A plate makes</th><th className="num">Time</th><th className="num">Filament</th></tr></thead>
              <tbody>{all.map((p: any) => {
                const on = items[key(p)];
                return (
                  <tr key={key(p)} className={on ? '' : 'faded'}>
                    <td className="wide"><label className="inline"><input type="checkbox" checked={!!on} onChange={(e) => { if (e.target.checked) change(key(p), { qty: 1, pieces: 1 }); else setItems(Object.fromEntries(Object.entries(items).filter(([k]) => k !== key(p)))); }} />
                      <img className="mini" src={`/api/files/${p.file_id}/plates/${p.plate}/thumb`} alt="" onError={(e) => { (e.target as HTMLElement).style.visibility = 'hidden'; }} /> {plateName(p)}</label></td>
                    <td className="num" data-label="Needed for one">{on && <input type="number" min="0.01" step="any" required value={on.qty} onChange={(e) => change(key(p), { qty: e.target.value })} aria-label={`Needed of ${plateName(p)}`} />}</td>
                    <td className="num" data-label="A plate makes">{on && <input type="number" min="1" step="1" required value={on.pieces} onChange={(e) => change(key(p), { pieces: e.target.value })} aria-label={`Pieces on ${plateName(p)}`} />}</td>
                    <td className="num" data-label="Time">{dur(p.hours * 3600)}</td><td className="num" data-label="Filament">{grams(p.grams)}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
        )}
        {!auto && all.length > 0 && <p className="muted">Example: if one product needs 2 hooks and a plate makes 4, two products take one plate.</p>}
        <h4>Bought parts</h4>
        {parts.map((p, i) => (
          <div className="row part-row" key={i}>
            <select className="grow" required value={p.part_id ?? ''} onChange={(e) => setParts(parts.map((x, n) => (n === i ? { ...x, part_id: e.target.value } : x)))} aria-label="Part"><option value="">Choose a part</option>{stock.map((s) => <option key={s.id} value={s.id}>{s.name} ({money(s.price)}, {s.qty} in stock)</option>)}</select>
            <input type="number" min="0.01" step="any" required value={p.qty} onChange={(e) => setParts(parts.map((x, n) => (n === i ? { ...x, qty: e.target.value } : x)))} aria-label="How many of this part" />
            <button type="button" className="icon" aria-label="Remove part" onClick={() => setParts(parts.filter((_, n) => n !== i))}>✕</button>
          </div>
        ))}
        {stock.length ? <button type="button" className="ghost small" onClick={() => setParts([...parts, { qty: 1 }])}>+ Add screws, magnets or another part</button>
          : <p className="muted">Add screws, magnets and other parts under <a href="#/maintenance">Maintenance → Parts</a> to include them in the cost.</p>}
        <footer>
          {set.id && project.sets.length > 1 && <button type="button" className="danger ghost" onClick={() => confirm(`Delete “${set.name}”? Its stock count goes too.`) && attempt(() => del(`/sets/${set.id}`).then(reload)).then((ok) => ok && onClose())}>Delete</button>}
          {set.id && project.sets[0].id !== set.id && <button type="button" className="ghost" onClick={() => attempt(() => put(`/sets/${set.id}`, { main: true }).then(reload), 'This is now the one shown in the library.').then((ok) => ok && onClose())}>Show first</button>}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>Cancel</button><button className="primary">Save</button>
        </footer>
      </form>
    </Modal>
  );
}

function BuildModal({ set, onClose, reload }: { set: any; onClose: () => void; reload: () => void }) {
  const { data: printers } = useData<any[]>('/printers', []);
  const [v, setV] = useState<any>({ qty: 1 });
  const qty = Math.max(1, Math.floor(Number(v.qty)) || 1);
  const count = (i: any) => Math.ceil((qty * i.qty) / i.pieces - 1e-9);
  const hours = set.items.reduce((a: number, i: any) => a + i.hours * count(i), 0);
  const weight = set.items.reduce((a: number, i: any) => a + i.grams * count(i), 0);
  const prints = set.items.reduce((a: number, i: any) => a + count(i), 0);
  const short = set.parts.filter((p: any) => p.stock < p.qty * qty);
  return (
    <Modal title={`Print “${set.name}”`} onClose={onClose}>
      <form onSubmit={async (e) => {
        e.preventDefault();
        if (await attempt(() => post(`/sets/${set.id}/builds`, { qty, printer_id: v.printer_id }).then((r) => { notify(`Build ${r.number}: ${plural(r.added, 'print')} added to the queue.`); reload(); }))) onClose();
      }}>
        <Fields values={v} onChange={setV} fields={[
          { key: 'qty', label: 'How many complete', type: 'number', step: '1', required: true },
          { key: 'printer_id', label: 'Printer', type: 'select', options: printers.map((p) => ({ value: p.id, label: p.name })), hint: 'Leave empty for any printer that fits.' },
        ]} />
        <ul className="list">{set.items.map((i: any) => <li key={`${i.file_root}:${i.plate}`}><span className="grow">{plateName(i)}</span><span className="muted">{plural(count(i), 'print')}</span></li>)}</ul>
        <p className="muted">{plural(prints, 'print')} · {dur(hours * 3600)} · {grams(weight)} of filament</p>
        {short.length > 0 && <div className="notice warn">Too few in your parts stock: {short.map((p: any) => `${p.name} (needs ${p.qty * qty}, has ${p.stock})`).join(', ')}.</div>}
        <p className="muted">You can choose the filament for each print in the queue.</p>
        <footer><span className="spacer" /><button type="button" className="ghost" onClick={onClose}>Cancel</button><button className="primary">Add {plural(prints, 'print')} to the queue</button></footer>
      </form>
    </Modal>
  );
}

function Build({ b, reload }: { b: any; reload: () => void }) {
  const active = b.status === 'active';
  const [open, setOpen] = useState(active);
  return (
    <section className="panel build">
      <div className="row">
        <span className="grow"><b>Build {b.number}</b> · {b.qty} × {b.set_name}{b.order_number ? <> · <a href={`#/orders/${b.order_id}`}>order {b.order_number}</a></> : null}<br />
          <small className="muted">{active ? `${b.plates_done} of ${b.plates_needed} plates printed${b.qty > 1 ? `, enough for ${b.complete} complete` : ''}` : `${b.made} made · ${day(b.finished_at)} · ${money(b.cost)}`}</small></span>
        {active ? b.missing > 0 ? <Badge kind="warn">{plural(b.missing, 'plate')} missing</Badge> : <Badge kind="info">In the queue</Badge> : <Badge kind={b.status === 'done' ? 'ok' : 'muted'}>{b.status === 'done' ? 'Done' : 'Stopped'}</Badge>}
        {active && b.missing > 0 && <button className="primary" onClick={() => attempt(() => post(`/builds/${b.id}/queue`).then((r) => { notify(`${plural(r.added, 'print')} added to the queue.`); reload(); }))}>Queue what is missing</button>}
        <button className="ghost small" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide plates' : 'Show plates'}</button>
      </div>
      {active && <Bar value={b.plates_needed ? (b.plates_done / b.plates_needed) * 100 : 0} />}
      {open && (
        <ul className="list">{b.items.map((i: any, n: number) => (
          <li key={n}><span className="grow">{plateName(i)} <small className="muted">· version {i.version}</small></span>
            {i.failed > 0 && <small className="bad-text">{i.failed} failed</small>}
            {i.waiting > 0 && <small className="muted">{i.waiting} in the queue</small>}
            <span className="num">{i.done} of {i.need}</span>
            {active && i.done < i.need && <button className="ghost small" title="Use this if the plate was already printed some other way" onClick={() => attempt(() => put(`/builds/${b.id}`, { item: n, have: i.have + 1 }).then(reload))}>I have one</button>}
            {active && i.have > 0 && <button className="ghost small" title={`${i.have} counted by hand`} onClick={() => attempt(() => put(`/builds/${b.id}`, { item: n, have: i.have - 1 }).then(reload))}>Undo</button>}
          </li>
        ))}</ul>
      )}
      {active && open && <footer><span className="spacer" /><button className="ghost danger small" onClick={() => confirm(b.complete ? `Stop this build? The ${b.complete} complete go into stock and the rest of its prints leave the queue.` : 'Stop this build? Its prints leave the queue.') && attempt(() => post(`/builds/${b.id}/stop`).then(reload), 'Build stopped.')}>Stop build</button></footer>}
    </section>
  );
}

// ---------- The project ----------
export function ProjectPage({ id }: { id: number }) {
  const { data: p, reload } = useData<any>(`/projects/${id}`, null);
  const { data: projects, reload: reloadList } = useData<any[]>('/projects', []);
  const [tab, setTab] = useState('print');
  const [file, setFile] = useState<number | null>(null);
  const [set, setSet] = useState<any>(null);
  const [build, setBuild] = useState<any>(null);
  const [edit, setEdit] = useState(false);
  const [merge, setMerge] = useState(false);
  const [todo, setTodo] = useState(false);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const states = Object.values(usePrinterStates()).map((s) => s.gcode_state).join();
  useEffect(() => { const t = setTimeout(reload, 500); return () => clearTimeout(t); }, [states, reload]);
  if (!p) return <PageHead title="Project" />;
  const both = () => { reload(); reloadList(); };
  const add = async (files: FileList | File[]) => { if (await uploadFiles(files, p.id)) both(); };
  const addPhotos = (files: File[]) => {
    if (!files.length) return;
    const form = new FormData();
    for (const f of files) form.append('file', f);
    attempt(() => api(`/projects/${p.id}/photos`, { method: 'POST', body: form }).then(both), 'Photos added.');
  };
  const main = p.sets[0];
  const open = p.files.find((f: any) => f.id === file);
  const fact = (label: string, v: any) => v ? <><dt>{label}</dt><dd>{v}</dd></> : null;
  const todosOpen = p.todos.filter((t: any) => !t.done_at).length;
  return (
    <div className={drag ? 'dropping' : ''}
      onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); add(e.dataTransfer.files); }}>
      <PageHead title={p.name}>
        <button className="ghost" onClick={() => setMerge(true)}>Merge</button>
        <button onClick={() => setEdit(true)}>Edit</button>
        <button onClick={() => input.current?.click()}>Upload files</button>
        {main && <button className="primary" disabled={!!main.problem} title={main.problem ?? ''} onClick={() => setBuild(main)}>Print complete…</button>}
        <input ref={input} type="file" multiple hidden onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ''; }} />
      </PageHead>
      <p className="muted crumbs"><a href="#/library">Library</a> / {p.category || 'Project'}</p>
      <div className="panel project-head">
        {p.cover ? <img src={p.cover} alt="" /> : <div className="thumb-blank">No picture</div>}
        <div className="grow">
          <p>{p.stage && <Badge kind={STAGE_KIND[p.stage]}>{STAGE_LABEL[p.stage]}</Badge>}{String(p.tags ?? '').split(',').map((t) => t.trim()).filter(Boolean).map((t) => <Badge key={t} kind="muted">{t}</Badge>)}</p>
          <dl className="facts">
            {fact('Filament', p.filaments.length > 0 && p.filaments.map((f: any, i: number) => <span key={i} className="chip"><Swatch color={f.color} /> {f.type}</span>))}
            {fact('Stored in', p.location)}{fact('Licence', p.licence)}
            {fact('Link', p.link && <a href={p.link} target="_blank" rel="noreferrer">{p.link.replace(/^https?:\/\//, '').slice(0, 60)}</a>)}
            {fact('Added', day(p.created_at))}
          </dl>
          {p.description && <p className="pre">{p.description}</p>}
        </div>
      </div>
      <div className="tiles four">
        <div className="tile"><span>In stock</span><b>{p.stock}</b><small>{p.building ? `${plural(p.sets.length, 'kind')}, more being made` : 'finished products'}</small></div>
        <div className="tile"><span>Cost for one</span><b>{main && (main.real_cost ?? main.estimated_cost) > 0 ? money(main.real_cost ?? main.estimated_cost) : '–'}</b><small>{main?.real_cost != null ? `real, from ${main.real_from} made` : 'estimated by the slicer’s figures'}</small></div>
        <div className="tile"><span>Price and margin</span><b>{main?.price != null ? money(main.price) : '–'}</b><small className={main?.margin < 0 ? 'bad-text' : ''}>{main?.margin != null ? `${money(main.margin)} left${main.price > 0 ? ` (${Math.round((main.margin / main.price) * 100)}%)` : ''}` : main?.suggested_price > 0 ? `suggested ${money(main.suggested_price)}` : 'set under the complete print'}</small></div>
        <div className="tile"><span>Plates printed</span><b>{p.prints}</b><small>{p.finished ? `${Math.round((p.failed / p.finished) * 100)}% failed · last ${day(p.last_printed)}` : 'none yet'}</small></div>
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[['print', 'Complete prints'], ['files', `Files (${p.files.length})`], ['photos', `Photos (${p.photos.length})`], ['todos', `To-dos (${todosOpen})`], ['history', 'History']]} />

      {tab === 'print' && (
        <>
          {p.sets.map((s: any) => (
            <section className="panel" key={s.id}>
              <div className="row"><span className="grow"><b>{s.name}</b><br /><small className="muted">{s.items.length ? `${plural(s.prints, 'print')} · ${dur(s.hours * 3600)} · ${grams(s.grams)}` : 'No plates yet'}{s.price != null ? ` · ${money(s.price)}` : ''} · {s.stock} in stock{s.free < s.stock ? `, ${s.free} not promised to an order` : ''}</small></span>
                <button onClick={() => setSet(s)}>Edit</button><button disabled={!!s.problem} onClick={() => setBuild(s)}>Print…</button></div>
              {s.problem && <p className="notice info">{s.problem}</p>}
              {(s.items.length > 0 || s.parts.length > 0) && (
                <ul className="list">
                  {s.items.map((i: any) => <li key={`${i.file_root}:${i.plate}`}>{i.file_id && <img className="mini" src={`/api/files/${i.file_id}/plates/${i.plate}/thumb`} alt="" onError={(e) => { (e.target as HTMLElement).style.visibility = 'hidden'; }} />}<span className="grow">{plateName(i)}{i.pieces > 1 && <small className="muted"> · a plate makes {i.pieces}</small>}</span>× {i.qty}</li>)}
                  {s.parts.map((x: any) => <li key={'p' + x.part_id}><span className="grow">{x.name} <small className="muted">· bought, {x.stock} in stock</small></span>× {x.qty}</li>)}
                </ul>
              )}
              {s.auto && s.items.length > 0 && <p className="muted">Every plate in the project. Choose “Edit” if one complete print takes something else.</p>}
            </section>
          ))}
          <p><button className="ghost" onClick={() => setSet({})}>+ Add another complete print</button></p>
          {p.builds.length > 0 && <h3>Builds</h3>}
          {p.builds.map((b: any) => <Build key={`${b.id}${b.status}`} b={b} reload={reload} />)}
        </>
      )}
      {tab === 'files' && (!p.files.length ? <Empty>Drop files here or use “Upload files”.</Empty> : (
        <div className="table-wrap"><table className="cards">
          <thead><tr><th>File</th><th>Kind</th><th>Version</th><th className="num">Plates</th><th className="num">Size</th><th>Changed</th></tr></thead>
          <tbody>{p.files.map((f: any) => {
            const now = f.versions.find((v: any) => v.is_current);
            return (
              <tr key={f.id} className="click" tabIndex={0} onClick={() => setFile(f.id)} onKeyDown={(e) => e.key === 'Enter' && setFile(f.id)}>
                <td className="wide"><div className="project-cell">{f.thumb ? <img src={`/api/files/${f.id}/thumb`} alt="" /> : <span className="thumb-blank">{f.kind.toUpperCase()}</span>}<span><b>{f.name}</b>{now?.version_note && <small className="muted">{now.version_note}</small>}</span></div></td>
                <td data-label="Kind">{f.printable ? <Badge kind="ok">Sliced</Badge> : f.kind.toUpperCase()}</td>
                <td data-label="Version">{f.version}{f.versions.length > 1 && <small className="muted"> of {f.versions.length}</small>}</td>
                <td className="num" data-label="Plates">{f.plates.length || null}</td><td className="num" data-label="Size">{bytes(f.size)}</td><td data-label="Changed">{day(f.created_at)}</td>
              </tr>
            );
          })}</tbody>
        </table></div>
      ))}
      {tab === 'photos' && (
        <>
          <p><label className="button">Add photos<input type="file" accept="image/jpeg,image/png,image/webp" multiple hidden onChange={(e) => { addPhotos([...(e.target.files ?? [])]); e.target.value = ''; }} /></label></p>
          {!p.photos.length && <Empty>Photos of the finished product. The first one becomes the project’s picture in the library.</Empty>}
          <div className="grid files">{p.photos.map((x: any) => (
            <div className="card file" key={x.id}><a href={`/api/photos/${x.id}`} target="_blank" rel="noreferrer"><img src={`/api/photos/${x.id}`} alt={`Added ${day(x.created_at)}`} loading="lazy" /></a>
              <div className="row">{p.cover_id === x.id ? <Badge kind="ok">Picture in the library</Badge> : <button className="ghost small" onClick={() => attempt(() => put(`/projects/${p.id}`, { cover_id: x.id }).then(both))}>Use as picture</button>}
                <button className="icon" aria-label="Delete photo" onClick={() => confirm('Delete this photo? This cannot be undone.') && attempt(() => del(`/photos/${x.id}`).then(both))}>✕</button></div></div>
          ))}</div>
        </>
      )}
      {tab === 'todos' && (
        <>
          <p><button onClick={() => setTodo(true)}>Add to-do</button></p>
          {!p.todos.length && <Empty>Nothing to do for this project.</Empty>}
          {p.todos.length > 0 && <ul className="list panel">{p.todos.map((t: any) => <li key={t.id}><a className="grow" href={`#/todo/${t.id}`}>{t.title}</a>{t.steps.length > 0 && <small className="muted">{t.steps.filter((s: any) => s.done).length} of {t.steps.length} steps</small>}{t.done_at ? <Badge kind="ok">Done</Badge> : t.due_date ? <small className="muted">due {day(t.due_date + 'T12:00:00')}</small> : null}</li>)}</ul>}
        </>
      )}
      {tab === 'history' && (!p.jobs.length ? <Empty>Nothing from this project has been printed yet.</Empty> : (
        <div className="table-wrap"><table className="cards">
          <thead><tr><th>Print</th><th>Finished</th><th className="num">Duration</th><th className="num">Filament</th><th className="num">Cost</th><th>Result</th></tr></thead>
          <tbody>{p.jobs.map((j: any) => (
            <tr key={j.id}><td className="wide"><a href={`#/prints/job/${j.id}`}><b>{j.name}</b></a>{j.build_number && <small className="muted"> · build {j.build_number}</small>}{j.fail_reason && <><br /><small className="bad-text reason">{j.fail_reason}</small></>}</td>
              <td data-label="Finished">{dayTime(j.finished_at)}</td><td className="num" data-label="Duration">{dur(j.duration_s)}</td><td className="num" data-label="Filament">{grams(j.filament_g)}</td><td className="num" data-label="Cost">{money(j.total_cost)}</td><td data-label="Result"><Status value={j.status} /></td></tr>
          ))}</tbody>
        </table></div>
      ))}

      {open && <FileModal key={open.id} file={open} projects={projects} onClose={() => setFile(null)} reload={both} />}
      {set && <SetModal set={set} project={p} onClose={() => setSet(null)} reload={both} />}
      {build && <BuildModal set={build} onClose={() => setBuild(null)} reload={both} />}
      {edit && <FormModal title="Edit project" fields={PROJECT_FIELDS} initial={Object.fromEntries(PROJECT_FIELDS.map((f) => [f.key, p[f.key]]))} onClose={() => setEdit(false)} onSave={(v) => put(`/projects/${p.id}`, v).then(both)}>
        <footer className="plain"><button type="button" className="danger ghost" onClick={() => confirm(`Delete “${p.name}” with its ${plural(p.files.length, 'file')}, all their versions, and its photos? This cannot be undone. The print history stays.`) && attempt(() => del(`/projects/${p.id}`), 'Project deleted.').then((ok) => { if (ok) location.hash = '#/library'; })}>Delete project</button></footer>
      </FormModal>}
      {merge && <FormModal title="Merge with another project" saveLabel="Merge" initial={{}} onClose={() => setMerge(false)}
        fields={[{ key: 'into', label: 'Move everything to', type: 'select', required: true, full: true, options: [{ value: '', label: 'Choose a project' }, ...projects.filter((x) => x.id !== p.id).map((x) => ({ value: x.id, label: x.name }))], hint: `Files, photos, to-dos and builds move there, and “${p.name}” is removed.` }]}
        onSave={(v) => post(`/projects/${p.id}/merge`, { into: v.into }).then(() => { location.hash = `#/library/project/${v.into}`; })} />}
      {todo && <FormModal title="Add to-do" initial={{}} onClose={() => setTodo(false)} fields={[{ key: 'title', label: 'What to do', required: true, full: true }, { key: 'due_date', label: 'Due', type: 'date' }, { key: 'step_lines', label: 'Steps', type: 'textarea', hint: 'One step per line' }]}
        onSave={({ step_lines, ...v }) => post('/todos', { ...v, project_id: p.id, steps: String(step_lines ?? '').split('\n').map((s) => ({ text: s })) }).then(reload)} />}
    </div>
  );
}
