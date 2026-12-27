import { useEffect } from 'react';
import { useData, usePrinterStates, money, grams, dur, day, dayTime } from '../api';
import { Status, Swatch, Empty, PageHead } from '../ui';
import { PrinterCard } from './Printers';
import { NextUp } from './Flow';
import { Icon } from '../icons';

export function Dashboard() {
  const { data: printers, loaded, reload: reloadPrinters } = useData<any[]>('/printers', []);
  const { data: nexts, reload: reloadNext } = useData<Record<number, any>>('/printers/next', {});
  const refresh = () => { reloadPrinters(); reloadNext(); };
  const { data: d, reload } = useData<any>('/dashboard', null);
  const states = usePrinterStates();
  // Refresh the summary when a printer changes state (a print started or ended).
  const key = Object.values(states).map((s) => s.gcode_state).join();
  useEffect(() => { reload(); refresh(); }, [key, reload]);

  return (
    <>
      <PageHead title="Dashboard" />
      {loaded && !printers.length && <Empty>No printers yet. <a href="#/printers">Add your first printer</a> to see it here.</Empty>}
      {printers.length > 0 && <h2 className="section">Printers</h2>}
      <div className="grid cards">{printers.map((p) => <div key={p.id} className="stack"><PrinterCard printer={p} state={states[p.id]} /><NextUp printer={p} state={states[p.id]} next={nexts[p.id] ?? null} reload={refresh} /></div>)}</div>
      {d && (
        <>
          <h2 className="section">This month</h2>
          <div className="tiles">
            <div className="tile"><i><Icon name="check" /></i><span>Prints</span><b>{d.month.prints}</b><small>{d.month.failed} failed</small></div>
            <div className="tile"><i><Icon name="clock" /></i><span>Print time</span><b>{Math.round(d.month.hours)} h</b><small>&nbsp;</small></div>
            <div className="tile"><i><Icon name="filament" /></i><span>Filament used</span><b>{grams(d.month.filament_g)}</b><small>&nbsp;</small></div>
            <div className="tile"><i><Icon name="coin" /></i><span>Print cost</span><b>{money(d.month.cost)}</b><small>&nbsp;</small></div>
            <a className="tile" href="#/prints"><i><Icon name="queue" /></i><span>In queue</span><b>{d.queued}</b><small>jobs waiting</small></a>
            <a className="tile" href="#/orders"><i><Icon name="orders" /></i><span>Open orders</span><b>{d.open_orders}</b><small>accepted or in progress</small></a>
            <a className="tile" href="#/todo"><i><Icon name="todo" /></i><span>To-dos</span><b>{d.todos_open}</b><small>open</small></a>
          </div>
          <h2 className="section">Activity</h2>
          <div className="grid two">
            <section className="panel">
              <h3>Needs attention</h3>
              {!d.low_spools.length && !d.maintenance_due.length && !d.low_parts.length && !d.to_review && !d.to_dry.length && !d.todos_due.length && <p className="muted">Nothing right now.</p>}
              <ul className="list">
                {d.to_review > 0 && <li><a href="#/prints/review">{d.to_review} finished print{d.to_review === 1 ? '' : 's'} to check</a><span className="muted">result, filament, order</span></li>}
                {d.todos_due.map((t: any) => <li key={'t' + t.id}><a href={`#/todo/${t.id}`}>To do: {t.title}</a><span className="muted">due {day(t.due_date + 'T12:00:00')}</span></li>)}
                {d.maintenance_due.map((t: any) => <li key={'m' + t.id}><a href="#/maintenance">Maintenance due: {t.name}</a><span className="muted">{t.printer_name}</span></li>)}
                {d.low_spools.map((s: any) => (
                  <li key={'s' + s.id}><a href="#/filament"><Swatch color={s.color_hex} /> Low filament: {[s.brand, s.material, s.color_name].filter(Boolean).join(' ')}</a><span className="muted">{grams(s.remaining_g)} left</span></li>
                ))}
                {d.to_dry.map((s: any) => (
                  <li key={'d' + s.id}><a href={`#/filament/spool/${s.id}`}><Swatch color={s.color_hex} /> Dry before use: {[s.brand, s.material, s.color_name].filter(Boolean).join(' ')}</a><span className="muted">{s.dry_days} days out</span></li>
                ))}
                {d.low_parts.map((p: any) => <li key={'p' + p.id}><a href="#/maintenance">Low stock: {p.name}</a><span className="muted">{p.qty} left</span></li>)}
              </ul>
            </section>
            <section className="panel">
              <h3>Recent prints</h3>
              {!d.recent.length && <p className="muted">Finished prints will appear here.</p>}
              <ul className="list">
                {d.recent.map((j: any) => (
                  <li key={j.id}>
                    <span className="grow"><b>{j.name}</b><br /><small className="muted">{j.printer_name} · {dayTime(j.finished_at)} · {dur(j.duration_s)}</small></span>
                    <span className="muted">{money(j.total_cost)}</span>
                    <Status value={j.status} />
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </>
      )}
    </>
  );
}
