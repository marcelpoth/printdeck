import { useEffect, useRef, useState } from 'react';
import { api, useData, usePrinterStates, post, attempt, notify, isActive, dayTime, dur } from '../api';
import type { PState } from '../api';
import { PageHead, Status } from '../ui';
import { StateBadge } from './Printers';
import { JobModal } from './Prints';

type Next = { id: number; name: string } | null;

/** Marks a printer's plate as clear, optionally starting the next job that is ready. */
async function clearPlate(printer: any, startNext: boolean, reload: () => void) {
  await attempt(async () => {
    const r = await post(`/printers/${printer.id}/plate-clear`, { start_next: startNext });
    notify(r.started ? `Started “${r.started}” on ${printer.name}.` : startNext ? 'Plate marked clear. Nothing in the queue is ready to start.' : 'Plate marked clear.');
    reload();
  });
}

/** Under a printer on the dashboard: confirm the plate is clear and start the next job with one click. */
export function NextUp({ printer, state, next, reload }: { printer: any; state?: PState; next: Next; reload: () => void }) {
  if (!state?.online || isActive(state)) return null;
  if (!printer.plate_clear) {
    return (
      <div className="next-up warn">
        <b>Remove the finished print</b>
        <div className="row">
          {next && <button className="primary" onClick={() => clearPlate(printer, true, reload)}>Plate is clear · start “{next.name}”</button>}
          <button onClick={() => clearPlate(printer, false, reload)}>Plate is clear</button>
        </div>
      </div>
    );
  }
  if (!next) return null;
  return (
    <div className="next-up">
      <span className="muted">Next up</span>
      <button className="primary" onClick={() => confirm(`Is the build plate on ${printer.name} clear?`) && clearPlate(printer, true, reload)}>Start “{next.name}”</button>
    </div>
  );
}

/** Opened from a notification when a print ends: look at the result, clear the plate, start the next one. */
export function ClearPage({ id }: { id: number }) {
  const { data: printers, reload: reloadPrinters } = useData<any[]>('/printers', []);
  const { data: nexts, reload: reloadNext } = useData<Record<number, Next>>('/printers/next', {});
  const { data: history, reload: reloadHistory } = useData<any[]>('/jobs?view=history&limit=30', []);
  const states = usePrinterStates();
  const [review, setReview] = useState<any>(null);
  const printer = printers.find((p) => p.id === id);
  const state = states[id];
  const reload = () => { reloadPrinters(); reloadNext(); reloadHistory(); };
  useEffect(reload, [state?.gcode_state]);
  if (!printer) return <PageHead title="Printer" />;
  const last = history.find((j) => j.printer_id === id);
  const next = nexts[id] ?? null;
  const busy = isActive(state);
  return (
    <>
      <PageHead title={printer.name}><StateBadge state={state} /></PageHead>
      <div className="clear-page">
        {last && (
          <section className="panel">
            <h3>Last print</h3>
            <div className="row"><span><b>{last.name}</b><br /><small className="muted">{dayTime(last.finished_at)} · {dur(last.duration_s)}</small></span><Status value={last.status} /></div>
            {last.fail_reason && <p className="bad-text">{last.fail_reason}</p>}
            {last.reviewed ? <p className="muted">Checked.</p> : (
              <div className="row big">
                <button onClick={() => attempt(() => post(`/jobs/${last.id}/reviewed`).then(reload), 'Marked as checked.')}>Result is right</button>
                <button onClick={() => setReview(last)}>Change result or filament…</button>
              </div>
            )}
          </section>
        )}
        <section className="panel">
          <h3>Build plate</h3>
          {busy ? <p className="muted">The printer is printing.</p> : !state?.online ? <p className="muted">The printer is offline.</p> : (
            <>
              <p>{printer.plate_clear ? 'The plate is marked clear.' : 'Remove the finished print, then confirm here.'}{next ? <> Next in the queue and ready: <b>{next.name}</b>.</> : ' Nothing in the queue is ready to start on this printer.'}</p>
              <div className="row big">
                {next && <button className="primary" onClick={() => clearPlate(printer, true, reload)}>Plate is clear · start “{next.name}”</button>}
                {!printer.plate_clear && <button onClick={() => clearPlate(printer, false, reload)}>Plate is clear, start nothing</button>}
              </div>
            </>
          )}
          <p><a href={`#/printers/${id}`}>Open the printer</a> · <a href="#/prints">Open the queue</a></p>
        </section>
      </div>
      {review && <JobModal job={review} onClose={() => setReview(null)} reload={reload} />}
    </>
  );
}

/** Jump to any printer, spool, file, print or order by typing. Opens with Ctrl+K, ⌘K or "/". */
export function SearchPalette({ open, setOpen }: { open: boolean; setOpen: (v: boolean) => void }) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<any[]>([]);
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement)?.tagName ?? '');
      if ((e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !typing)) {
        e.preventDefault();
        setOpen(true);
      } else if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [setOpen]);
  useEffect(() => {
    if (open) { setQ(''); setRows([]); setTimeout(() => input.current?.focus(), 0); }
  }, [open]);
  useEffect(() => {
    if (q.trim().length < 2) return setRows([]);
    let live = true;
    const t = setTimeout(() => api(`/search?q=${encodeURIComponent(q)}`).then((r) => { if (live) { setRows(r); setAt(0); } }).catch(() => {}), 150);
    return () => { live = false; clearTimeout(t); };
  }, [q]);
  if (!open) return null;
  const go = (r: any) => { if (r) { location.hash = r.href; setOpen(false); } };
  return (
    <div className="palette-back" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div className="palette" role="dialog" aria-label="Search">
        <input ref={input} type="search" value={q} placeholder="Search printers, spools, files, prints and orders" aria-label="Search everything"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setAt(Math.min(at + 1, rows.length - 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setAt(Math.max(at - 1, 0)); }
            else if (e.key === 'Enter') go(rows[at]);
          }} />
        {q.trim().length >= 2 && !rows.length && <p className="muted">Nothing found.</p>}
        <ul>
          {rows.map((r, i) => (
            <li key={r.href} className={i === at ? 'at' : ''} onMouseEnter={() => setAt(i)} onClick={() => go(r)}>
              <small>{r.type}</small><b>{r.title}</b><span className="muted">{r.detail}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
