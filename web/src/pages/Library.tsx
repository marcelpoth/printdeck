import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useData, useStored, api, post, attempt, notify, day, dur, grams, money } from '../api';
import { Badge, Empty, FormModal, PageHead, Swatch } from '../ui';
import { PROJECT_FIELDS, STAGE_KIND, STAGE_LABEL } from './projectFields';

/** Uploads files, to one project or to wherever their names fit, and says what became of them. */
export async function uploadFiles(files: FileList | File[], projectId?: number): Promise<any[] | null> {
  if (!files.length) return null;
  const form = new FormData();
  if (projectId) form.append('project_id', String(projectId));
  for (const f of files) form.append('file', f);
  let added: any[] | null = null;
  await attempt(async () => {
    added = (await api('/files', { method: 'POST', body: form })).added as any[];
    notify(added.length === 1
      ? added[0].known ? `${added[0].name} is already in the library.` : added[0].version > 1 ? `${added[0].name} was added as version ${added[0].version}.` : `${added[0].name} was added.`
      : `${added.length} files uploaded.`);
  });
  return added;
}

const words = (tags?: string | null) => String(tags ?? '').split(',').map((t) => t.trim()).filter(Boolean);
const failRate = (p: any) => (p.finished ? p.failed / p.finished : null);
const materials = (p: any): string[] => [...new Set<string>(p.filaments.map((f: any) => f.type).filter(Boolean))];

interface Column { key: string; label: string; num?: boolean; value: (p: any) => string | number | null; show: (p: any) => ReactNode; first?: 'desc' }
const COLUMNS: Column[] = [
  { key: 'category', label: 'Category', value: (p) => p.category, show: (p) => p.category },
  { key: 'stage', label: 'Status', value: (p) => (p.stage ? Object.keys(STAGE_LABEL).indexOf(p.stage) : null), show: (p) => p.stage && <Badge kind={STAGE_KIND[p.stage]}>{STAGE_LABEL[p.stage]}</Badge> },
  { key: 'tags', label: 'Tags', value: (p) => p.tags, show: (p) => p.tags && <span className="muted">{words(p.tags).join(', ')}</span> },
  { key: 'material', label: 'Filament type', value: (p) => materials(p).join(', ') || null, show: (p) => p.filaments.length > 0 && <span className="materials">{p.filaments.slice(0, 4).map((f: any, i: number) => <Swatch key={i} color={f.color} />)} {materials(p).join(', ')}</span> },
  { key: 'hours', label: 'Print time', num: true, value: (p) => p.hours || null, show: (p) => p.hours > 0 && dur(p.hours * 3600) },
  { key: 'grams', label: 'Filament', num: true, value: (p) => p.grams || null, show: (p) => p.grams > 0 && grams(p.grams) },
  { key: 'plates', label: 'Plates', num: true, value: (p) => p.plates || null, show: (p) => p.plates || null },
  { key: 'cost', label: 'Cost', num: true, value: (p) => p.real_cost ?? (p.estimated_cost || null), show: (p) => (p.real_cost != null ? money(p.real_cost) : p.estimated_cost > 0 ? <span className="muted" title="Estimated from the slicer’s figures">~{money(p.estimated_cost)}</span> : null) },
  { key: 'price', label: 'Price', num: true, value: (p) => p.price, show: (p) => p.price != null && money(p.price) },
  { key: 'margin', label: 'Margin', num: true, value: (p) => p.margin, show: (p) => p.margin != null && <span className={p.margin < 0 ? 'bad-text' : ''}>{money(p.margin)}</span> },
  { key: 'stock', label: 'In stock', num: true, first: 'desc', value: (p) => p.stock, show: (p) => p.stock || <span className="muted">0</span> },
  { key: 'location', label: 'Stored in', value: (p) => p.location, show: (p) => p.location },
  { key: 'prints', label: 'Plates printed', num: true, first: 'desc', value: (p) => p.prints, show: (p) => p.prints || <span className="muted">0</span> },
  { key: 'failures', label: 'Failure rate', num: true, first: 'desc', value: failRate, show: (p) => p.finished > 0 && `${Math.round(failRate(p)! * 100)}%` },
  { key: 'last_printed', label: 'Last printed', first: 'desc', value: (p) => p.last_printed, show: (p) => day(p.last_printed) },
  { key: 'files', label: 'Files', num: true, value: (p) => p.file_count, show: (p) => p.file_count },
  { key: 'version', label: 'Version', num: true, value: (p) => p.version || null, show: (p) => p.version > 0 && `v${p.version}` },
  { key: 'licence', label: 'Licence', value: (p) => p.licence, show: (p) => p.licence },
  { key: 'updated_at', label: 'Files changed', first: 'desc', value: (p) => p.updated_at, show: (p) => day(p.updated_at) },
  { key: 'created_at', label: 'Added', first: 'desc', value: (p) => p.created_at, show: (p) => day(p.created_at) },
];
const DEFAULT_COLUMNS = ['category', 'stage', 'material', 'hours', 'cost', 'price', 'stock', 'last_printed'];

const QUICK: [string, string, (p: any) => boolean][] = [
  ['all', 'All', () => true],
  ['printable', 'Ready to print', (p) => p.printable],
  ['building', 'Being made', (p) => !!p.building],
  ['stock', 'In stock', (p) => p.stock > 0],
  ['unsliced', 'Not sliced', (p) => !p.printable],
  ['never', 'Never printed', (p) => !p.last_printed],
];
const GROUPS: Record<string, [string, (p: any) => string]> = {
  category: ['category', (p) => p.category || 'No category'],
  stage: ['status', (p) => STAGE_LABEL[p.stage] ?? 'No status'],
  material: ['filament type', (p) => materials(p).join(', ') || 'Not sliced'],
};
const START = { q: '', quick: 'all', category: '', stage: '', material: '', tag: '' };

export function Library({ id }: { id?: number }) {
  const { data: projects, reload, loaded } = useData<any[]>('/projects', []);
  const [f, setF] = useStored('pd-library-filter', START, sessionStorage);
  const [view, setView] = useStored('pd-library-view', { sort: 'updated_at', desc: true, group: '', columns: DEFAULT_COLUMNS });
  const [adding, setAdding] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // Links to a file lead to its project.
  useEffect(() => {
    if (id) api('/files').then((files: any[]) => { const file = files.find((x) => x.id === id); location.replace(file ? `#/library/project/${file.project_id}` : '#/library'); }).catch(() => {});
  }, [id]);
  const upload = async (files: FileList | File[]) => {
    setBusy(true);
    const added = await uploadFiles(files);
    setBusy(false);
    const into = [...new Set((added ?? []).map((a) => a.project_id))];
    if (into.length === 1) location.hash = `#/library/project/${into[0]}`;
    else reload();
  };
  const list = (get: (p: any) => string[]) => [...new Set(projects.flatMap(get))].sort((a, b) => a.localeCompare(b));
  const options = useMemo(() => ({ category: list((p) => (p.category ? [p.category] : [])), material: list(materials), tag: list((p) => words(p.tags)) }), [projects]);

  const found = projects.filter((p) => {
    const text = [p.name, p.category, p.tags, p.description, p.location, p.licence, STAGE_LABEL[p.stage], ...p.file_names, ...materials(p)].join(' ').toLowerCase();
    return f.q.toLowerCase().split(/\s+/).every((w: string) => text.includes(w))
      && (!f.category || p.category === f.category) && (!f.stage || p.stage === f.stage)
      && (!f.material || materials(p).includes(f.material)) && (!f.tag || words(p.tags).some((t) => t.toLowerCase() === f.tag.toLowerCase()));
  });
  const quick = QUICK.find(([k]) => k === f.quick) ?? QUICK[0];
  const column = COLUMNS.find((c) => c.key === view.sort);
  const value = column?.value ?? ((p: any) => p.name);
  const shown = found.filter(quick[2]).sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    // Projects without a value come last, whichever way the list is sorted.
    if (x == null || x === '' || y == null || y === '') return Number(x == null || x === '') - Number(y == null || y === '') || a.name.localeCompare(b.name);
    const d = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
    return (view.desc ? -d : d) || a.name.localeCompare(b.name);
  });
  const columns = COLUMNS.filter((c) => view.columns.includes(c.key));
  const group = GROUPS[view.group];
  const groups: [string, any[]][] = group ? [...new Set(shown.map(group[1]))].sort().map((g) => [g, shown.filter((p) => group[1](p) === g)]) : [['', shown]];
  const sortBy = (key: string, first?: string) => setView({ ...view, sort: key, desc: view.sort === key ? !view.desc : first === 'desc' });
  const head = (key: string, label: string, num?: boolean, first?: string) => (
    <th key={key} className={num ? 'num' : ''} aria-sort={view.sort === key ? (view.desc ? 'descending' : 'ascending') : undefined}>
      <button className="sort" onClick={() => sortBy(key, first)}>{label}{view.sort === key ? (view.desc ? ' ↓' : ' ↑') : ''}</button>
    </th>
  );
  const filtered = JSON.stringify(f) !== JSON.stringify(START);
  const select = (key: 'category' | 'material' | 'tag', label: string) => options[key].length > 0 && (
    <select value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })} aria-label={label}>
      <option value="">{label}</option>{options[key].map((o) => <option key={o}>{o}</option>)}
    </select>
  );
  return (
    <div className={drag ? 'dropping' : ''}
      onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); upload(e.dataTransfer.files); }}>
      <PageHead title="Library">
        <button onClick={() => setAdding(true)}>New project</button>
        <button className="primary" disabled={busy} onClick={() => input.current?.click()}>{busy ? 'Uploading…' : 'Upload files'}</button>
        <input ref={input} type="file" multiple hidden onChange={(e) => { upload([...(e.target.files ?? [])]); e.target.value = ''; }} />
      </PageHead>
      {loaded && !projects.length ? <Empty>Drop files here or use “Upload files”. Each file gets a project, and files with the same name share one. Sliced <code>.gcode.3mf</code> files can be printed from here; STL, STEP and other files are kept for reference.</Empty> : (
        <>
          <div className="spool-tools">
            <input type="search" placeholder="Search name, file, tag, filament…" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} aria-label="Search projects" />
            {select('category', 'Any category')}
            <select value={f.stage} onChange={(e) => setF({ ...f, stage: e.target.value })} aria-label="Status"><option value="">Any status</option>{Object.entries(STAGE_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
            {select('material', 'Any filament')}
            {select('tag', 'Any tag')}
            {filtered && <button className="ghost" onClick={() => setF(START)}>Clear</button>}
          </div>
          <div className="spool-tools">
            <div className="filters">{QUICK.map(([k, label, test]) => <button key={k} className={'filter' + (k === quick[0] ? ' active' : '')} aria-pressed={k === quick[0]} onClick={() => setF({ ...f, quick: k })}>{label} <small>{found.filter(test).length}</small></button>)}</div>
            <span className="spacer" />
            <select className="phone-only" value={view.sort} onChange={(e) => sortBy(e.target.value, COLUMNS.find((c) => c.key === e.target.value)?.first)} aria-label="Sort by">
              <option value="name">Sort by name</option>{COLUMNS.map((c) => <option key={c.key} value={c.key}>Sort by {c.label.toLowerCase()}</option>)}
            </select>
            <select value={view.group} onChange={(e) => setView({ ...view, group: e.target.value })} aria-label="Group by"><option value="">No groups</option>{Object.entries(GROUPS).map(([k, [l]]) => <option key={k} value={k}>Group by {l}</option>)}</select>
            <button aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>Columns</button>
          </div>
          {choosing && (
            <fieldset className="panel column-picker"><legend className="overline">Columns to show</legend>
              {COLUMNS.map((c) => <label key={c.key} className="inline"><input type="checkbox" checked={view.columns.includes(c.key)} onChange={(e) => setView({ ...view, columns: e.target.checked ? [...view.columns, c.key] : view.columns.filter((k: string) => k !== c.key) })} /> {c.label}</label>)}
              <button className="ghost small" onClick={() => setView({ ...view, columns: DEFAULT_COLUMNS })}>Use the standard columns</button>
            </fieldset>
          )}
          {loaded && !shown.length && <Empty>No project matches. <button className="ghost" onClick={() => setF(START)}>Show all</button></Empty>}
          {shown.length > 0 && (
            <div className="table-wrap">
              <table className="cards projects">
                <thead><tr>{head('name', 'Project')}{columns.map((c) => head(c.key, c.label, c.num, c.first))}</tr></thead>
                {groups.map(([name, rows]) => (
                  <tbody key={name}>
                    {name && <tr className="group-row"><th colSpan={columns.length + 1}>{name} <small className="muted">{rows.length}</small></th></tr>}
                    {rows.map((p) => (
                      <tr key={p.id} className="click" onClick={(e) => { if (!(e.target as HTMLElement).closest('a')) location.hash = `#/library/project/${p.id}`; }}>
                        <td className="wide"><div className="project-cell">
                          {p.cover ? <img src={p.cover} alt="" loading="lazy" /> : <span className="thumb-blank">{(p.kinds[0] ?? '–').toUpperCase()}</span>}
                          <span><a href={`#/library/project/${p.id}`}><b>{p.name}</b></a>
                            <small className="muted">{p.building ? `Being made: ${p.building.done} of ${p.building.needed} plates${p.building.missing ? `, ${p.building.missing} missing` : ''}` : p.printable ? `${p.plates} plate${p.plates === 1 ? '' : 's'}` : p.file_count ? 'Not sliced yet' : 'No files yet'}</small></span>
                        </div></td>
                        {columns.map((c) => <td key={c.key} className={c.num ? 'num' : ''} data-label={c.label}>{c.show(p) || null}</td>)}
                      </tr>
                    ))}
                  </tbody>
                ))}
              </table>
            </div>
          )}
        </>
      )}
      {adding && <FormModal title="New project" fields={PROJECT_FIELDS} initial={{}} saveLabel="Create" onClose={() => setAdding(false)} onSave={(v) => post('/projects', v).then((r) => { location.hash = `#/library/project/${r.id}`; })} />}
    </div>
  );
}
