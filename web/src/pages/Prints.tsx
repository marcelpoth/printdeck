import { useEffect, useState } from 'react';
import { api, useData, usePrinterStates, post, put, del, attempt, notify, money, grams, dur, dayTime, slotName, trayIndex, isActive } from '../api';
import type { Tray } from '../api';
import { FilamentChips, FilamentModal, FilamentPicker, spoolLabel, traysOf } from './Plates';
import { Badge, Bar, Empty, Fields, Finder, finds, Modal, PageHead, Status, Swatch, Tabs } from '../ui';


function colorDistance(a: string, b: string) {
  const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) || 0);
  const [x, y] = [rgb(a), rgb(b)];
  return Math.abs(x[0] - y[0]) + Math.abs(x[1] - y[1]) + Math.abs(x[2] - y[2]);
}
/** Picks the loaded tray that best matches a sliced filament: same material first, then closest colour. */
function bestTray(f: any, trays: Tray[]) {
  const loaded = trays.filter((t) => t.type);
  const same = loaded.filter((t) => t.type.toUpperCase() === String(f.type).toUpperCase());
  const pool = same.length ? same : loaded;
  if (!pool.length) return -1;
  return trayIndex([...pool].sort((a, b) => colorDistance(a.color, f.color) - colorDistance(b.color, f.color))[0]);
}

/** A date as the value of a date-and-time input, in the browser's time zone. */
const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

/** Whether a queued job can start now, and if not, what is in the way. */
function Ready({ job }: { job: any }) {
  const rs: any[] = job.readiness ?? [];
  const ready = rs.filter((r) => r.status === 'ready');
  if (ready.length) return <Badge kind="ok">Ready on {ready.map((r) => r.printer_name).join(', ')}</Badge>;
  if (rs.length && rs.every((x) => x.status === 'model')) return <small className="warn-text">{rs.length === 1 ? `${rs[0].issues[0]}.` : `Sliced for the ${job.sliced_for}, and none of your printers is one. Slice it again for the printer you want to use.`}</small>;
  const r = rs.find((x) => x.status === 'filament') ?? rs.find((x) => x.status === 'busy') ?? rs.find((x) => x.status !== 'model');
  if (!r) return null;
  if (r.status === 'filament') return <small className="warn-text">{r.printer_name}: {r.issues.join('. ')}.</small>;
  return <small className="muted">{r.status === 'busy' ? `Waiting for ${r.printer_name} to be free` : `${r.printer_name} is offline`}</small>;
}

function StartModal({ job, onClose, reload }: { job: any; onClose: () => void; reload: () => void }) {
  const { data: printers } = useData<any[]>('/printers', []);
  const { data: files } = useData<any[]>('/files', []);
  const { data: spools } = useData<any[]>('/spools', []);
  const states = usePrinterStates();
  const [printerId, setPrinterId] = useState<number | ''>(job.printer_id ?? '');
  const [mapping, setMapping] = useState<Record<number, number>>({});
  const [opts, setOpts] = useState<any>({ bed_levelling: 1, flow_cali: 0, vibration_cali: 0, timelapse: 0 });
  const [choice, setChoice] = useState<any>(job.filament_choice ?? {});
  const [clear, setClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [later, setLater] = useState(!!job.start_at);
  const [at, setAt] = useState(() => localInput(job.start_at ? new Date(job.start_at) : new Date(Date.now() + 3600_000)));
  // Why this file cannot be printed on a printer: it was sliced for another model.
  const wrong = (id: number): string | undefined => job.readiness?.find((r: any) => r.printer_id === id && r.status === 'model')?.issues[0];
  const schedule = async () => {
    setBusy(true);
    const ok = await attempt(() => put(`/jobs/${job.id}/schedule`, { start_at: new Date(at).toISOString(), printer_id: printerId, options: opts, filament_choice: choice }), 'Scheduled.');
    setBusy(false);
    if (ok) {
      reload();
      onClose();
    }
  };
  useEffect(() => {
    const fits = printers.filter((p) => !wrong(p.id));
    if (!printerId && fits.length === 1) setPrinterId(fits[0].id);
  }, [printers.length]);
  const s = printerId ? states[printerId] : undefined;
  const plate = files.find((f) => f.id === job.file_id)?.plates.find((p: any) => p.index === job.plate);
  const filaments: any[] = plate?.filaments ?? [];
  // On the H3C every slot has its own tool: leave out those with another nozzle size than the file needs.
  const trays = traysOf(s).filter((t) => !t.nozzle || !plate?.nozzle || t.nozzle === plate.nozzle);
  // The slot with the filament picked in the queue; -1 when it is not loaded in this printer. Without a pick, the best match.
  const slotFor = (f: any) => {
    const c = job.filament_choice?.[f.id];
    if (!c) return bestTray(f, trays);
    if (!c.spool_id) return c.printer_id === printerId && trays.some((t) => t.type === c.type && trayIndex(t) === c.slot) ? c.slot : -1;
    const spool = spools.find((x) => x.id === c.spool_id && x.printer_id === printerId);
    const tray = spool && trays.find((t) => t.type && t.ams_id === spool.ams_id && t.tray_id === spool.tray_id);
    return tray ? trayIndex(tray) : -1;
  };
  const trayKey = trays.map((t) => `${trayIndex(t)}${t.type}${t.color}`).join();
  useEffect(() => {
    setMapping(Object.fromEntries(filaments.map((f) => [f.id, slotFor(f)])));
  }, [printerId, trayKey, filaments.length, spools.length]);
  const ready = !!s?.online && !isActive(s);
  const start = async () => {
    setBusy(true);
    const maxId = Math.max(0, ...filaments.map((f) => f.id));
    const ams_mapping = Array.from({ length: maxId }, (_, i) => mapping[i + 1] ?? -1);
    const ok = await attempt(() => post(`/jobs/${job.id}/start`, { printer_id: printerId, ams_mapping, options: opts }), 'Sent to the printer.');
    setBusy(false);
    if (ok) {
      reload();
      onClose();
    }
  };
  return (
    <Modal title={`Start “${job.name}”`} onClose={onClose}>
      <div className="fields">
        <label className="full"><span>Printer</span>
          <select value={printerId} onChange={(e) => setPrinterId(e.target.value ? Number(e.target.value) : '')}>
            <option value="">Choose a printer</option>
            {printers.map((p) => <option key={p.id} value={p.id} disabled={!!wrong(p.id)}>{p.name}{wrong(p.id) ? ` (${p.model}, file is for ${job.sliced_for})` : states[p.id]?.online ? (isActive(states[p.id]) ? ' (busy)' : '') : ' (offline)'}</option>)}
          </select>
        </label>
      </div>
      <div className="fields">
        <label><span>When</span>
          <select value={later ? 'later' : 'now'} onChange={(e) => setLater(e.target.value === 'later')} aria-label="When to start">
            <option value="now">Now</option><option value="later">At a set time</option>
          </select>
        </label>
        {later && <label><span>Start at</span><input type="datetime-local" value={at} min={localInput(new Date())} onChange={(e) => setAt(e.target.value)} /></label>}
      </div>
      {later && <div className="notice info">PrintDeck starts this print by itself at that time, with the filament chosen below. It does not start if the printer is busy or offline, the right filament is not loaded, or another print has run on the printer in the meantime. You get a notification if it is skipped.</div>}
      {printerId && wrong(printerId) && <div className="notice bad">{wrong(printerId)}.</div>}
      {printerId && !wrong(printerId) && !ready && !later && <div className="notice warn">{s?.online ? 'This printer is busy.' : 'This printer is offline.'}</div>}
      {plate && <p className="muted">Plate {plate.index} · about {dur(plate.prediction_s)} · {grams(plate.weight_g)} of filament</p>}
      {filaments.length > 0 && later && <><h4>Filament</h4><FilamentPicker filaments={filaments} value={choice} onChange={setChoice} printerId={printerId || null} /></>}
      {filaments.length > 0 && printerId && !later && (
        <>
          <h4>Filament</h4>
          {filaments.map((f) => {
            const chosen = trays.find((t) => trayIndex(t) === mapping[f.id]);
            const spool = chosen && spools.find((x) => x.printer_id === printerId && x.ams_id === chosen.ams_id && x.tray_id === chosen.tray_id);
            return (
              <div className="map-row" key={f.id}>
                <span><Swatch color={f.color} /> {f.type} · {grams(f.used_g)}</span>
                <span>→</span>
                <select value={mapping[f.id] ?? -1} onChange={(e) => setMapping({ ...mapping, [f.id]: Number(e.target.value) })} aria-label={`Slot for filament ${f.id}`}>
                  <option value={-1}>Choose a slot</option>
                  {trays.filter((t) => t.type).map((t) => <option key={trayIndex(t)} value={trayIndex(t)}>{slotName(t.ams_id, t.tray_id)}: {t.name || t.type}</option>)}
                </select>
                <small className={spool && spool.remaining_g < f.used_g ? 'bad-text' : 'muted'}>
                  {!chosen ? (job.filament_choice?.[f.id] ? 'The filament chosen in the queue is not loaded in this printer. Choose a slot, or load it first.' : '') : !spool ? 'No spool linked to this slot: usage will not be deducted.' : spool.remaining_g < f.used_g ? `Only ${grams(spool.remaining_g)} left on this spool.` : `${grams(spool.remaining_g)} on the spool`}
                </small>
              </div>
            );
          })}
        </>
      )}
      <h4>Options</h4>
      <Fields values={opts} onChange={setOpts} fields={[
        { key: 'bed_levelling', label: 'Bed levelling', type: 'checkbox' },
        { key: 'flow_cali', label: 'Flow calibration', type: 'checkbox' },
        { key: 'vibration_cali', label: 'Vibration calibration', type: 'checkbox' },
        { key: 'timelapse', label: 'Record timelapse', type: 'checkbox' },
      ]} />
      <label className="confirm"><input type="checkbox" checked={clear} onChange={(e) => setClear(e.target.checked)} /> {later ? 'The build plate is clear, and nothing will be put on it before the start time.' : 'The build plate is clear and the printer is ready.'}</label>
      <footer>
        <span className="spacer" />
        <button className="ghost" onClick={onClose}>Cancel</button>
        {later
          ? <button className="primary" disabled={!printerId || !!wrong(printerId) || !clear || busy || !at} onClick={schedule}>Schedule</button>
          : <button className="primary" disabled={!ready || !!wrong(printerId as number) || !clear || busy || filaments.some((f) => (mapping[f.id] ?? -1) < 0)} onClick={start}>{busy ? 'Uploading…' : 'Start print'}</button>}
      </footer>
    </Modal>
  );
}

function UsageRows({ rows, setRows, spools }: { rows: any[]; setRows: (r: any[]) => void; spools: any[] }) {
  const set = (i: number, patch: any) => setRows(rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  return (
    <>
      <h4>Filament used</h4>
      {rows.map((r, i) => (
        <div className="map-row usage" key={i}>
          <select value={r.spool_id ?? ''} onChange={(e) => set(i, { spool_id: e.target.value ? Number(e.target.value) : null })} aria-label="Spool">
            <option value="">{r.label && !r.spool_id ? r.label : 'No spool'}</option>
            {spools.filter((s) => !s.archived || s.id === r.spool_id).map((s) => <option key={s.id} value={s.id}>{spoolLabel(s)}</option>)}
          </select>
          <input type="number" step="any" min="0" value={r.grams} onChange={(e) => set(i, { grams: e.target.value })} aria-label="Grams" />
          <span>g</span>
          <button type="button" className="icon" onClick={() => setRows(rows.filter((_, n) => n !== i))} aria-label="Remove">✕</button>
        </div>
      ))}
      <button type="button" className="ghost small" onClick={() => setRows([...rows, { spool_id: null, grams: 0 }])}>+ Add filament</button>
    </>
  );
}

import { JobMedia } from './More';

export function JobModal({ job, onClose, reload }: { job: any; onClose: () => void; reload: () => void }) {
  const { data: spools } = useData<any[]>('/spools', []);
  const { data: orders } = useData<any[]>('/orders', []);
  const { data: printers } = useData<any[]>('/printers', []);
  const manual = !job.id;
  const finished = ['done', 'failed', 'cancelled'].includes(job.status);
  const [v, setV] = useState<any>(job);
  const [rows, setRows] = useState<any[]>((job.filaments ?? []).map((f: any) => ({ ...f, grams: Math.round(f.grams * 100) / 100 })));
  const orderOpts = orders.map((o) => ({ value: o.id, label: `${o.number} ${o.title}` }));
  const save = () =>
    attempt(() => (manual ? post('/jobs/manual', { ...v, filaments: rows }) : put(`/jobs/${job.id}`, { ...v, ...(finished ? { filaments: rows } : {}) })).then(reload)).then((ok) => ok && onClose());
  return (
    <Modal title={manual ? 'Log a print' : job.name} onClose={onClose}>
      {!manual && finished && !job.reviewed && <div className="notice info">Check that the result and the filament used are right, link an order if it belongs to one, then save.</div>}
      {!manual && finished && <JobMedia job={job} />}
      {!manual && finished && (
        <dl className="facts">
          <dt>Printer</dt><dd>{job.printer_name ?? '–'}</dd>
          <dt>Finished</dt><dd>{dayTime(job.finished_at)} · {dur(job.duration_s)}</dd>
          {job.status !== 'done' && <><dt>Stopped at</dt><dd>{Math.round(job.progress)}%{job.end_layer ? ` · layer ${job.end_layer.replace('/', ' of ')}` : ''}</dd></>}
          {job.fail_reason && <><dt>Reason</dt><dd className="bad-text">{job.fail_reason}</dd></>}
          <dt>Cost</dt><dd>{money(job.total_cost)} <small className="muted">(filament {money(job.filament_cost)}, electricity {money(job.energy_cost)}, machine {money(job.machine_cost)})</small></dd>
          <dt>Usage from</dt><dd>{{ slicer: job.source === 'external' ? 'Slicer estimate, read from the printer' : 'Slicer estimate', ams: 'AMS reading', manual: 'Entered by hand' }[job.usage_source as string] ?? 'Not recorded: add it below'}</dd>
        </dl>
      )}
      <form onSubmit={(e) => { e.preventDefault(); save(); }}>
        <Fields values={v} onChange={setV} fields={[
          { key: 'name', label: 'Name', required: true, full: true },
          ...(manual ? [
            { key: 'printer_id', label: 'Printer', type: 'select' as const, options: printers.map((p) => ({ value: p.id, label: p.name })) },
            { key: 'status', label: 'Result', type: 'select' as const, required: true, options: [{ value: 'done', label: 'Done' }, { value: 'failed', label: 'Failed' }, { value: 'cancelled', label: 'Cancelled' }] },
            { key: 'duration_min', label: 'Duration (minutes)', type: 'number' as const },
            { key: 'finished_at', label: 'Date', type: 'date' as const },
          ] : []),
          ...(!manual && finished ? [{ key: 'status', label: 'Result', type: 'select' as const, required: true, options: [{ value: 'done', label: 'Done' }, { value: 'failed', label: 'Failed' }, { value: 'cancelled', label: 'Cancelled' }] }] : []),
          ...(job.status === 'queued' && !job.build_id && job.plates?.length > 1 ? [{ key: 'plate', label: 'Plate', type: 'select' as const, required: true, options: job.plates.map((n: number) => ({ value: n, label: `Plate ${n}` })) }] : []),
          ...(job.status === 'queued' && !job.start_at ? [{ key: 'printer_id', label: 'Printer', type: 'select' as const, options: printers.map((p) => ({ value: p.id, label: p.name })) }] : []),
          { key: 'order_id', label: 'Order', type: 'select', options: orderOpts },
          { key: 'notes', label: 'Notes', type: 'textarea' },
        ]} />
        {(manual || finished) && <UsageRows rows={rows} setRows={setRows} spools={spools} />}
        <footer>
          {!manual && job.status !== 'printing' && <button type="button" className="danger ghost" onClick={() => confirm('Delete this record? Filament it used is returned to the spools.') && attempt(() => del(`/jobs/${job.id}`).then(reload)).then((ok) => ok && onClose())}>Delete</button>}
          {!manual && finished && job.file_id && <button type="button" className="ghost" onClick={() => attempt(() => post(`/jobs/${job.id}/reprint`).then(reload), 'Added to the queue.').then((ok) => ok && onClose())}>Print again</button>}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button className="primary">Save</button>
        </footer>
      </form>
    </Modal>
  );
}

function Queue({ openId }: { openId?: number }) {
  const { data: jobs, reload, loaded } = useData<any[]>('/jobs', []);
  const states = usePrinterStates();
  const [start, setStart] = useState<any>(null);
  const [edit, setEdit] = useState<any>(null);
  const [filament, setFilament] = useState<any>(null);
  const { data: spools } = useData<any[]>('/spools', []);
  const key = Object.values(states).map((s) => s.gcode_state).join();
  useEffect(reload, [key, reload]);
  // Opened from search: show that print.
  useEffect(() => {
    if (openId) api(`/jobs/${openId}`).then(setEdit).catch(() => notify('That print no longer exists.', 'error'));
  }, [openId]);
  // Readiness also depends on loaded filament and spool stock, which change without a state change.
  useEffect(() => {
    const t = setInterval(reload, 20_000);
    return () => clearInterval(t);
  }, [reload]);
  const running = jobs.filter((j) => j.status !== 'queued');
  const queued = jobs.filter((j) => j.status === 'queued');
  const move = (i: number, d: number) => {
    const ids = queued.map((j) => j.id);
    [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
    attempt(() => post('/jobs/reorder', { ids }).then(reload));
  };
  return (
    <>
      {running.length > 0 && <h3>Printing now</h3>}
      {running.map((j) => {
        const s = states[j.printer_id];
        return (
          <div className="card job" key={j.id}>
            {j.has_thumb ? <img src={`/api/jobs/${j.id}/thumb`} alt="" /> : <div className="thumb-blank" />}
            <div className="grow">
              <div className="row"><b>{j.name}</b><Status value={j.status} /></div>
              <small className="muted"><a href={`#/printers/${j.printer_id}`}>{j.printer_name}</a>{j.source === 'external' ? ' · started outside PrintDeck' : ''}{j.order_number ? ` · order ${j.order_number}` : ''}</small>
              <Bar value={s && isActive(s) ? s.percent : j.progress} />
            </div>
            {(!s?.online || !isActive(s)) && j.status === 'printing' && (
              <button className="ghost small" title="Use this if the app missed the end of the print" onClick={() => attempt(() => post(`/jobs/${j.id}/finish`, { status: 'done' }).then(reload))}>Mark as done</button>
            )}
          </div>
        );
      })}
      <h3>Queue</h3>
      {loaded && !queued.length && <Empty>The queue is empty. Upload a sliced <code>.3mf</code> in the <a href="#/library">Library</a> and choose “Print complete”.</Empty>}
      {queued.map((j, i) => (
        <div className="card job" key={j.id}>
          {j.has_thumb ? <img src={`/api/jobs/${j.id}/thumb?plate=${j.plate}`} alt="" /> : <div className="thumb-blank" />}
          <div className="grow">
            <b>{j.name}</b><br />
            <small className="muted">{j.printer_name ?? (j.sliced_for ? `Any ${j.sliced_for}` : 'Any printer')} · plate {j.plate}{j.plates?.length > 1 ? ` of ${j.plates.length}` : ''}{j.build_number ? <> · <a href={`#/library/project/${j.project_id}`}>{j.project_name}, build {j.build_number}</a></> : null}{j.order_number ? ` · order ${j.order_number}` : ''}</small>
            <FilamentChips job={j} spools={spools} onClick={() => setFilament(j)} />
            <div className="ready">
              {j.start_at && <Badge kind="info">Starts {dayTime(j.start_at)}</Badge>}
              <Ready job={j} />
              {(j.readiness ?? []).filter((r: any) => r.status === 'filament').slice(0, 1).flatMap((r: any) => r.fetch).map((f: string) => <small key={f} className="muted">→ {f}.</small>)}
              {j.schedule_note && <small className="bad-text">Not started as scheduled: {j.schedule_note}</small>}
            </div>
          </div>
          {j.start_at && <button className="ghost small" onClick={() => attempt(() => del(`/jobs/${j.id}/schedule`).then(reload), 'Schedule removed.')}>Cancel schedule</button>}
          <button className="icon" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up">↑</button>
          <button className="icon" disabled={i === queued.length - 1} onClick={() => move(i, 1)} aria-label="Move down">↓</button>
          <button className="ghost" onClick={() => setEdit(j)}>Edit</button>
          <button className="primary" onClick={() => setStart(j)}>Start…</button>
        </div>
      ))}
      {filament && <FilamentModal job={filament} siblings={queued.filter((x) => x.id !== filament.id && x.file_id === filament.file_id && x.order_id === filament.order_id).length} onClose={() => setFilament(null)} reload={reload} />}
      {start && <StartModal job={start} onClose={() => setStart(null)} reload={reload} />}
      {edit && <JobModal job={edit} onClose={() => setEdit(null)} reload={reload} />}
    </>
  );
}

function History({ onlyReview }: { onlyReview?: boolean }) {
  const { data: all, reload, loaded } = useData<any[]>('/jobs?view=history&limit=2000', []);
  const [edit, setEdit] = useState<any>(null);
  const [review, setReview] = useState(!!onlyReview);
  const toReview = all.filter((j) => !j.reviewed);
  const [q, setQ] = useState('');
  const [result, setResult] = useState('');
  const [printer, setPrinter] = useState('');
  const [limit, setLimit] = useState(200);
  const jobs = (review ? toReview : all).filter((j) => (!result || j.status === result) && (!printer || j.printer_name === printer)
    && finds(q, j.name, j.project_name, j.order_number, j.fail_reason, j.notes, j.build_number && `build ${j.build_number}`, ...j.filaments.map((f: any) => f.label)));
  // Refresh when a printer changes state, so a print that just ended shows up.
  const key = Object.values(usePrinterStates()).map((s) => s.gcode_state).join();
  useEffect(() => {
    const t = setTimeout(reload, 500);
    return () => clearTimeout(t);
  }, [key, reload]);
  return (
    <>
      <div className="row"><span className="muted">{jobs.length} print{jobs.length === 1 ? '' : 's'}
        {toReview.length > 0 && <>{' · '}<label className="inline"><input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} /> Only the {toReview.length} to check</label></>}</span><button onClick={() => setEdit({ status: 'done', duration_min: 60, filaments: [] })}>Log a print by hand</button></div>
      {all.length > 0 && <Finder value={q} onChange={setQ} placeholder="Search print, project, order or filament">
        <select value={result} onChange={(e) => setResult(e.target.value)} aria-label="Result"><option value="">Any result</option><option value="done">Done</option><option value="failed">Failed</option><option value="cancelled">Cancelled</option></select>
        <select value={printer} onChange={(e) => setPrinter(e.target.value)} aria-label="Printer"><option value="">Any printer</option>{[...new Set(all.map((j) => j.printer_name).filter(Boolean))].map((n) => <option key={n}>{n}</option>)}</select>
      </Finder>}
      {loaded && all.length > 0 && !jobs.length && !(review && !toReview.length) && <Empty>No print matches.</Empty>}
      {loaded && review && !toReview.length && <Empty>Every finished print has been checked.</Empty>}
      {loaded && !all.length && <Empty>No finished prints yet. Prints are recorded automatically while PrintDeck is connected to a printer, however they were started.</Empty>}
      {jobs.length > 0 && (
        <div className="table-wrap">
          <table className="cards">
            <thead><tr><th>Print</th><th>Printer</th><th>Finished</th><th className="num">Duration</th><th className="num">Filament</th><th className="num">Cost</th><th>Result</th></tr></thead>
            <tbody>
              {jobs.slice(0, limit).map((j) => (
                <tr key={j.id} className="click" onClick={() => setEdit(j)}>
                  <td className="wide"><b>{j.name}</b>{j.build_number && <small className="muted"> · build {j.build_number}</small>}{j.order_number && <small className="muted"> · {j.order_number}</small>}{j.fail_reason && <><br /><small className="bad-text reason">{j.fail_reason}</small></>}</td>
                  <td data-label="Printer">{j.printer_name}</td>
                  <td data-label="Finished">{dayTime(j.finished_at)}</td>
                  <td className="num" data-label="Duration">{dur(j.duration_s)}</td>
                  <td className="num" data-label="Filament">{j.usage_source ? grams(j.filament_g) : <span className="muted">add</span>}</td>
                  <td className="num" data-label="Cost">{money(j.total_cost)}</td>
                  <td data-label="Result"><Status value={j.status} />{!j.reviewed && <Badge kind="info">Check</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {jobs.length > limit && <p><button onClick={() => setLimit(limit + 200)}>Show more</button></p>}
      {edit && <JobModal job={edit} onClose={() => setEdit(null)} reload={reload} />}
    </>
  );
}

function Stats() {
  const { data, loaded } = useData<any>('/stats', { months: [], printers: [], materials: [], files: [], reasons: [] });
  const max = Math.max(1, ...data.months.map((m: any) => m.cost));
  if (loaded && !data.months.length) return <Empty>Statistics appear after the first finished print.</Empty>;
  return (
    <>
      <h3>By month</h3>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Month</th><th className="num">Prints</th><th className="num">Failed or cancelled</th><th className="num">Hours</th><th className="num">Filament</th><th className="num">Filament cost</th><th className="num">Electricity</th><th className="num">Machine</th><th className="num">Total</th><th style={{ width: 140 }} /></tr></thead>
          <tbody>
            {data.months.map((m: any) => (
              <tr key={m.month}>
                <td><b>{m.month}</b></td><td className="num">{m.prints}</td><td className="num">{m.not_done}</td><td className="num">{m.hours.toFixed(1)}</td>
                <td className="num">{grams(m.filament_g)}</td><td className="num">{money(m.filament_cost)}</td><td className="num">{money(m.energy_cost)}</td>
                <td className="num">{money(m.machine_cost)}</td><td className="num"><b>{money(m.cost)}</b></td><td><Bar value={(m.cost / max) * 100} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3>By printer</h3>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Printer</th><th className="num">Prints</th><th className="num">Failed</th><th className="num">Cancelled</th><th className="num">Failure rate</th><th className="num">Hours</th><th className="num">Filament</th><th className="num">Total cost</th></tr></thead>
          <tbody>{data.printers.map((p: any) => <tr key={p.id}><td><b>{p.name}</b></td><td className="num">{p.prints}</td><td className="num">{p.failed}</td><td className="num">{p.cancelled}</td><td className="num">{rate(p.failed, p.prints)}</td><td className="num">{p.hours.toFixed(1)}</td><td className="num">{grams(p.filament_g)}</td><td className="num">{money(p.cost)}</td></tr>)}</tbody>
        </table>
      </div>
      <Reliability data={data} />
    </>
  );
}

const rate = (failed: number, prints: number) => (prints ? `${Math.round((failed / prints) * 100)}%` : '–');

/** How often prints fail, by material and file, and the most common reasons. */
function Reliability({ data }: { data: any }) {
  return (
    <>
      <h3>Failures by material</h3>
      {data.materials.length ? (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Material</th><th className="num">Prints</th><th className="num">Failed</th><th className="num">Failure rate</th></tr></thead>
            <tbody>{data.materials.map((m: any) => <tr key={m.material}><td><b>{m.material}</b></td><td className="num">{m.prints}</td><td className="num">{m.failed}</td><td className="num">{rate(m.failed, m.prints)}</td></tr>)}</tbody>
          </table>
        </div>
      ) : <p className="muted">Shown once prints have recorded filament use.</p>}
      <h3>Files that have failed</h3>
      {data.files.length ? (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Print</th><th className="num">Times printed</th><th className="num">Failed</th><th className="num">Failure rate</th></tr></thead>
            <tbody>{data.files.map((f: any) => <tr key={f.name}><td><b>{f.name}</b></td><td className="num">{f.prints}</td><td className="num">{f.failed}</td><td className="num">{rate(f.failed, f.prints)}</td></tr>)}</tbody>
          </table>
        </div>
      ) : <p className="muted">No failed prints.</p>}
      {data.reasons.length > 0 && (
        <>
          <h3>Most common failure reasons</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Reason</th><th className="num">Times</th><th>Last time</th></tr></thead>
              <tbody>{data.reasons.map((r: any) => <tr key={r.reason}><td>{r.reason}</td><td className="num">{r.n}</td><td>{dayTime(r.last)}</td></tr>)}</tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}

export function Prints({ view, id }: { view?: string; id?: number }) {
  const [tab, setTab] = useState(view === 'history' || view === 'review' ? 'history' : view === 'stats' ? 'stats' : 'queue');
  return (
    <>
      <PageHead title="Prints" />
      <Tabs value={tab} onChange={setTab} tabs={[['queue', 'Queue'], ['history', 'History'], ['stats', 'Costs and statistics']]} />
      {tab === 'queue' ? <Queue openId={view === 'job' ? id : undefined} /> : tab === 'history' ? <History onlyReview={view === 'review'} /> : <Stats />}
    </>
  );
}
