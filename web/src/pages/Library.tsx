import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useData, api, post, put, del, attempt, notify, bytes, day, dur, grams } from '../api';
import { Badge, Empty, Fields, Modal, PageHead, Swatch } from '../ui';
import { FilamentPicker, mergeFilaments, PlatePicker } from './Plates';

const StlViewer = lazy(() => import('./StlViewer'));

function upload(files: FileList | File[], projectId: string, done: () => void, setBusy: (b: boolean) => void) {
  if (!files.length) return;
  const form = new FormData();
  if (projectId) form.append('project_id', projectId);
  for (const f of files) form.append('file', f);
  setBusy(true);
  attempt(() => api('/files', { method: 'POST', body: form }), `Uploaded ${files.length} file${files.length === 1 ? '' : 's'}.`).then(() => {
    setBusy(false);
    done();
  });
}

function FileModal({ file, files, projects, onClose, reload }: { file: any; files: any[]; projects: any[]; onClose: () => void; reload: () => void }) {
  const root = file.version_of ?? file.id;
  const versions = files.filter((x) => (x.version_of ?? x.id) === root).sort((a, b) => b.version - a.version);
  const { data: printers } = useData<any[]>('/printers', []);
  const { data: orders } = useData<any[]>('/orders', []);
  const [v, setV] = useState<any>(file);
  const [q, setQ] = useState<any>({ copies: 1 });
  const [plates, setPlates] = useState<number[]>(file.plates.map((p: any) => p.index));
  const [choice, setChoice] = useState<any>({});
  const filaments = mergeFilaments(file.plates.filter((p: any) => plates.includes(p.index)));
  const copies = Math.min(Math.max(Math.floor(Number(q.copies)) || 1, 1), 50);
  const prints = plates.length * copies;
  const queue = () => attempt(async () => {
    const r = await post('/jobs', { ...q, copies, plates, file_id: file.id, filament_choice: choice });
    notify(r.ids.length === 1 ? 'Added to the queue.' : `${r.ids.length} prints added to the queue.`);
  });
  const save = () => attempt(() => put(`/files/${file.id}`, v).then(reload), 'Saved.');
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
            { key: 'project_id', label: 'Project', type: 'select', options: projects.map((p) => ({ value: p.id, label: p.name })), full: true },
            ...(v.project_id ? [{ key: 'project_qty', label: 'Needed for the project', type: 'number' as const, step: '1' }] : []),
            { key: 'tags', label: 'Tags', placeholder: 'functional, gift', hint: 'Separate tags with commas.', full: true },
            { key: 'notes', label: 'Notes', type: 'textarea' },
          ]} />
          <footer>
            <button className="danger ghost" onClick={() => confirm('Delete this file from the library?') && attempt(() => del(`/files/${file.id}`).then(reload)).then((ok) => ok && onClose())}>Delete</button>
            <span className="spacer" />
            <a className="button ghost" href={`/api/files/${file.id}/download`}>Download</a>
            <button className="primary" onClick={save}>Save</button>
          </footer>
          <div className="subpanel">
            <h4>Versions</h4>
            <ul className="list">
              {versions.map((x) => (
                <li key={x.id}><span className="grow">{x.id === file.id ? <b>Version {x.version}</b> : <a href={`#/library/${x.id}`} onClick={onClose}>Version {x.version}</a>} <small className="muted">· {day(x.created_at)} · printed {x.printed}×</small></span>{x.id === versions[0].id && <Badge kind="ok">Latest</Badge>}</li>
              ))}
            </ul>
            <label className="button small">Upload a new version<input type="file" hidden onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              const form = new FormData();
              form.append('file', f);
              attempt(() => api(`/files/${file.id}/version`, { method: 'POST', body: form }).then(reload), 'New version added.').then((ok) => ok && onClose());
            }} /></label>
          </div>
          {file.printable ? (
            <div className="subpanel">
              <h4>Add to print queue</h4>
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
            <p className="muted subpanel">To print this from PrintDeck, slice it in Bambu Studio or OrcaSlicer and upload the exported <code>.gcode.3mf</code> (File → Export → Export plate sliced file).</p>
          )}
        </div>
      </div>
    </Modal>
  );
}

function ProjectsModal({ projects, onClose, reload }: { projects: any[]; onClose: () => void; reload: () => void }) {
  const [name, setName] = useState('');
  return (
    <Modal title="Projects" onClose={onClose}>
      <ul className="list">
        {projects.map((p) => (
          <li key={p.id}>
            <span className="grow"><a href={`#/library/project/${p.id}`} onClick={onClose}>{p.name}</a> <small className="muted">· {p.file_count} files</small></span>
            <button className="ghost small" onClick={() => { const n = prompt('Project name', p.name); if (n) attempt(() => put(`/projects/${p.id}`, { name: n }).then(reload)); }}>Rename</button>
            <button className="ghost small danger" onClick={() => confirm(`Delete project “${p.name}”? Its files stay in the library.`) && attempt(() => del(`/projects/${p.id}`).then(reload))}>Delete</button>
          </li>
        ))}
        {!projects.length && <li className="muted">No projects yet.</li>}
      </ul>
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (name.trim()) attempt(() => post('/projects', { name: name.trim() }).then(reload)).then(() => setName('')); }}>
        <input className="grow" value={name} onChange={(e) => setName(e.target.value)} placeholder="New project name" aria-label="New project name" />
        <button className="primary">Add</button>
      </form>
    </Modal>
  );
}

export function Library({ id }: { id?: number }) {
  const { data: files, reload, loaded } = useData<any[]>('/files', []);
  const { data: projects, reload: reloadProjects } = useData<any[]>('/projects', []);
  const [open, setOpen] = useState<any>(null);
  const [q, setQ] = useState('');
  const [project, setProject] = useState('');
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [manage, setManage] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const both = () => { reload(); reloadProjects(); };
  // Opened from search: show that file.
  useEffect(() => {
    const f = id ? files.find((x) => x.id === id) : null;
    if (f) setOpen(f);
  }, [id, files.length]);
  // Older versions of a file are reached from the newest one.
  const latest = files.filter((f) => !files.some((n) => (n.version_of ?? n.id) === (f.version_of ?? f.id) && n.version > f.version));
  const shown = latest.filter((f) => (!project || String(f.project_id) === project) && `${f.name} ${f.tags} ${f.project_name ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className={drag ? 'dropping' : ''}
      onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); upload(e.dataTransfer.files, project, both, setBusy); }}>
      <PageHead title="Library">
        <input type="search" placeholder="Search name or tag" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search files" />
        <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
          <option value="">All projects</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {project && <a className="button" href={`#/library/project/${project}`}>Parts list</a>}
        <button className="ghost" onClick={() => setManage(true)}>Projects</button>
        <button className="primary" disabled={busy} onClick={() => input.current?.click()}>{busy ? 'Uploading…' : 'Upload files'}</button>
        <input ref={input} type="file" multiple hidden accept=".3mf,.stl,.step,.stp,.obj,.gcode,.scad,.f3d,*/*" onChange={(e) => { upload(e.target.files ?? [], project, both, setBusy); e.target.value = ''; }} />
      </PageHead>
      {loaded && !files.length && <Empty>Drop files here or use “Upload files”. Sliced <code>.3mf</code> files can be sent to the print queue; STL, STEP and other files are stored for reference.</Empty>}
      <div className="grid files">
        {shown.map((f) => (
          <button className="card file" key={f.id} onClick={() => setOpen(f)}>
            {f.thumb ? <img src={`/api/files/${f.id}/thumb`} alt="" loading="lazy" /> : <div className="thumb-blank">{f.kind.toUpperCase()}</div>}
            <b title={f.name}>{f.name}</b>
            <small className="muted">{f.project_name ? f.project_name + ' · ' : ''}{bytes(f.size)}</small>
            <div>{f.printable ? <Badge kind="ok">Print-ready</Badge> : null}{f.version > 1 ? <Badge kind="info">v{f.version}</Badge> : null}{String(f.tags).split(',').map((t) => t.trim()).filter(Boolean).map((t) => <Badge key={t} kind="muted">{t}</Badge>)}</div>
          </button>
        ))}
      </div>
      {open && <FileModal file={open} files={files} projects={projects} onClose={() => setOpen(null)} reload={both} />}
      {manage && <ProjectsModal projects={projects} onClose={() => setManage(false)} reload={both} />}
    </div>
  );
}
