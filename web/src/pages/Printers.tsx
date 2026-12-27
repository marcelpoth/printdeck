import { useEffect, useState } from 'react';
import { notify, api, useData, usePrinterStates, post, put, del, attempt, isActive, STATE_LABEL, slotName, grams } from '../api';
import type { PState, Tray } from '../api';
import { Badge, Empty, FormModal, Modal, PageHead, Ring, STATUS_KIND, Swatch } from '../ui';
import type { Field } from '../ui';

const MODELS = ['A1 mini', 'A1', 'P1P', 'P1S', 'P2S', 'X1', 'X1C', 'X1E', 'H2S', 'H2D'];
const printerFields = (editing: boolean): Field[] => [
  { key: 'name', label: 'Name', required: true },
  { key: 'model', label: 'Model', type: 'select', required: true, options: MODELS.map((m) => ({ value: m, label: m })) },
  { key: 'ip', label: 'IP address', required: true, placeholder: '192.168.1.50', hint: 'On the printer: Settings → Network (or WLAN).' },
  { key: 'serial', label: 'Serial number', required: true, hint: 'On the printer: Settings → Device.' },
  { key: 'access_code', label: 'LAN access code', type: 'password', required: !editing, hint: editing ? 'Leave blank to keep the current code.' : 'On the printer: Settings → Network / LAN Only Mode.' },
  { key: 'camera', label: 'Camera', type: 'select', required: true, options: [
    { value: 'auto', label: 'Automatic (by model)' }, { value: 'jpeg', label: 'Image stream (A1 / P1 series)' },
    { value: 'rtsp', label: 'RTSP video (X1 / H2 series)' }, { value: 'off', label: 'Off' }] },
  { key: 'power_watts', label: 'Average power (W)', type: 'number', hint: 'Used for the electricity cost of each print.' },
  { key: 'hourly_rate', label: 'Machine rate per hour', type: 'number', hint: 'Wear and depreciation added to each print.' },
  { key: 'plug_type', label: 'Smart plug that measures energy', type: 'select', options: [{ value: 'shelly', label: 'Shelly Plus / Gen 2 or newer' }, { value: 'shelly1', label: 'Shelly Plug (first generation)' }, { value: 'tasmota', label: 'Tasmota' }], hint: 'Replaces the estimate with the measured electricity of each print.' },
  { key: 'plug_host', label: 'Address of the plug', placeholder: '192.168.1.60', hint: 'The plug must allow reading without a password.' },
  { key: 'timelapse', label: 'Make a timelapse of every print', type: 'checkbox' },
  { key: 'watch', label: 'Warn me when the camera picture looks wrong', type: 'checkbox' },
  ...(editing ? [{ key: 'print_hours', label: 'Total print hours', type: 'number', hint: 'Drives maintenance schedules.' } as Field] : []),
  { key: 'enabled', label: 'Connect to this printer', type: 'checkbox' },
  { key: 'notes', label: 'Notes', type: 'textarea' },
];
const NEW_PRINTER = { model: 'P1S', camera: 'auto', power_watts: 120, hourly_rate: 0, enabled: 1 };

export function StateBadge({ state }: { state?: PState }) {
  const s = state?.gcode_state ?? 'OFFLINE';
  return <Badge kind={STATUS_KIND[s]}>{STATE_LABEL[s] ?? s}</Badge>;
}

const remaining = (min: number) => (min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min left` : `${min} min left`);

export function PrinterCard({ printer, state }: { printer: any; state?: PState }) {
  const active = isActive(state);
  const kind = STATUS_KIND[state?.gcode_state ?? 'OFFLINE'] ?? 'muted';
  const trays = state ? [...state.ams.flatMap((a) => a.trays), ...(state.external?.type ? [state.external] : [])] : [];
  const now = state ? (state.tray_now === 254 ? '255-254' : state.tray_now < 16 ? `${Math.floor(state.tray_now / 4)}-${state.tray_now % 4}` : '') : '';
  const problem = state?.online && state.problems.find((p) => p.severe);
  return (
    <a className={`card printer-card ${kind}`} href={`#/printers/${printer.id}`}>
      <div className="row">
        <div className="grow"><b className="pc-name">{printer.name}</b><br /><small className="muted">{printer.model}</small></div>
        <StateBadge state={state} />
      </div>
      {active ? (
        <div className="pc-body">
          <Ring value={state!.percent} size={64} stroke={8} kind={state!.gcode_state === 'PAUSE' ? 'warn' : ''}>{Math.round(state!.percent)}%</Ring>
          <div className="grow">
            <div className="job-name">{state!.job_name || 'Print job'}</div>
            <small className="muted">Layer {state!.layer} of {state!.total_layers}</small><br />
            <small className="muted">{remaining(state!.remaining_min)}</small>
          </div>
        </div>
      ) : (
        <div className="pc-body idle">
          {problem ? <span className="bad-text">{problem.text || `Error ${problem.code}`}</span>
            : <span className="muted">{!printer.enabled ? 'Connection disabled' : state?.online ? (printer.plate_clear === 0 ? 'Finished print on the plate' : 'Ready for the next print') : state?.error || 'Connecting…'}</span>}
        </div>
      )}
      {state?.online && (
        <div className="pc-foot">
          <div className="trays" aria-label="Loaded filament">
            {trays.map((t) => <span key={`${t.ams_id}-${t.tray_id}`} className={'tray' + (t.type ? '' : ' none') + (now === `${t.ams_id}-${t.tray_id}` ? ' now' : '')} style={{ background: t.type ? t.color : undefined }} title={t.type ? `${slotName(t.ams_id, t.tray_id)}: ${t.name || t.type}` : `${slotName(t.ams_id, t.tray_id)}: empty`} />)}
          </div>
          <div className="temps">
            <span>Nozzle <b>{Math.round(state.nozzle)}°</b></span>
            <span>Bed <b>{Math.round(state.bed)}°</b></span>
            {state.chamber !== null && <span>Chamber <b>{Math.round(state.chamber)}°</b></span>}
          </div>
        </div>
      )}
    </a>
  );
}

export function Printers() {
  const { data: printers, reload, loaded } = useData<any[]>('/printers', []);
  const states = usePrinterStates();
  const [adding, setAdding] = useState(false);
  return (
    <>
      <PageHead title="Printers"><button className="primary" onClick={() => setAdding(true)}>Add printer</button></PageHead>
      {loaded && !printers.length && (
        <Empty>
          Add a Bambu Lab printer with its IP address, serial number and LAN access code.<br />
          To control the printer from here (pause, stop, start prints), turn on <b>LAN Only Mode</b> and <b>Developer Mode</b> on the printer.
        </Empty>
      )}
      <div className="grid cards">{printers.map((p) => <PrinterCard key={p.id} printer={p} state={states[p.id]} />)}</div>
      {adding && <FormModal title="Add printer" fields={printerFields(false)} initial={NEW_PRINTER} onClose={() => setAdding(false)} onSave={(v) => post('/printers', v).then(reload)} />}
    </>
  );
}

function Camera({ id }: { id: number }) {
  const [src, setSrc] = useState('');
  const [problem, setProblem] = useState('');
  useEffect(() => {
    let stop = false;
    let last = '';
    const tick = async () => {
      if (stop || document.hidden) return;
      try {
        const res = await fetch(`/api/printers/${id}/camera.jpg`);
        if (stop) return;
        if (!res.ok) return setProblem((await res.json().catch(() => null))?.problem ?? '');
        setProblem('');
        const url = URL.createObjectURL(await res.blob());
        setSrc(url);
        if (last) URL.revokeObjectURL(last);
        last = url;
      } catch {}
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [id]);
  return <div className="camera">{src && !problem ? <img src={src} alt="Printer camera" /> : <span className="muted camera-msg">{problem || 'Waiting for the camera…'}</span>}</div>;
}

function SlotModal({ printerId, tray, spools, onClose, reload }: { printerId: number; tray: Tray; spools: any[]; onClose: () => void; reload: () => void }) {
  const current = spools.find((s) => s.printer_id === printerId && s.ams_id === tray.ams_id && s.tray_id === tray.tray_id);
  const assign = (spoolId: number, slot: any) => attempt(() => post(`/spools/${spoolId}/assign`, slot).then(reload)).then((ok) => ok && onClose());
  const slot = { printer_id: printerId, ams_id: tray.ams_id, tray_id: tray.tray_id };
  const createFromTray = () =>
    attempt(async () => {
      const { id } = await post('/spools', { brand: 'Bambu Lab', material: tray.type || 'PLA', name: tray.name, color_hex: tray.color || '#888888', initial_g: 1000, remaining_g: tray.remain >= 0 ? tray.remain * 10 : 1000 });
      await post(`/spools/${id}/assign`, slot);
      reload();
    }, 'Spool created. Set its price under Filament.').then((ok) => ok && onClose());
  const candidates = spools.filter((s) => !s.archived && s !== current);
  return (
    <Modal title={`Spool in ${slotName(tray.ams_id, tray.tray_id)}`} onClose={onClose}>
      <p className="muted">Link the spool that is loaded in this slot, so filament used by prints is deducted from it.</p>
      {tray.type && <p>The printer reports: <Swatch color={tray.color} /> {tray.name || tray.type}{tray.remain >= 0 ? `, ${tray.remain}% left` : ''}</p>}
      <ul className="list pick">
        {candidates.map((s) => (
          <li key={s.id}>
            <button className="ghost" onClick={() => assign(s.id, slot)}>
              <Swatch color={s.color_hex} /> {[s.brand, s.material, s.color_name].filter(Boolean).join(' ')}
              <span className="muted"> · {grams(s.remaining_g)}{s.printer_id ? ` · now in ${s.printer_name} ${slotName(s.ams_id, s.tray_id)}` : ''}</span>
            </button>
          </li>
        ))}
        {!candidates.length && <li className="muted">No other spools in stock.</li>}
      </ul>
      <footer>
        {current && <button className="ghost" onClick={() => assign(current.id, { printer_id: null })}>Unlink current spool</button>}
        <span className="spacer" />
        {tray.type && <button className="ghost" onClick={createFromTray}>New spool from printer info</button>}
      </footer>
    </Modal>
  );
}

export function PrinterDetail({ id }: { id: number }) {
  const { data: printers, reload } = useData<any[]>('/printers', []);
  const { data: spools, reload: reloadSpools } = useData<any[]>('/spools', []);
  const s = usePrinterStates()[id];
  const [editing, setEditing] = useState(false);
  const [slot, setSlot] = useState<Tray | null>(null);
  const printer = printers.find((p) => p.id === id);
  if (!printer) return <PageHead title="Printer" />;
  const cmd = (action: string, value?: any) => attempt(() => post(`/printers/${id}/command`, { action, value }));
  const active = isActive(s);
  const trays: Tray[] = s ? [...s.ams.flatMap((a) => a.trays), ...(s.external ? [s.external] : [])] : [];
  const trayNow = s ? (s.tray_now === 254 ? '255-254' : s.tray_now < 16 ? `${Math.floor(s.tray_now / 4)}-${s.tray_now % 4}` : '') : '';

  return (
    <>
      <PageHead title={printer.name}>
        <StateBadge state={s} />
        <button className="ghost" onClick={() => setEditing(true)}>Edit</button>
      </PageHead>
      <p className="muted crumbs"><a href="#/printers">Printers</a> / {printer.model} · {Math.round(printer.print_hours)} print hours</p>
      {s && !s.online && printer.enabled ? <div className="notice bad">Not connected{s.error ? `: ${s.error}` : ''}. Check the IP address, serial number and access code, and that the printer is on.</div> : null}
      <div className="grid two">
        <section className="panel">
          {printer.camera !== 'off' && s?.online ? <Camera id={id} /> : <div className="camera"><span className="muted">{printer.camera === 'off' ? 'Camera is off' : 'Printer is offline'}</span></div>}
        </section>
        <section className="panel">
          <h3>{active ? s!.job_name || 'Print job' : 'Status'}</h3>
          {active ? (
            <div className="pc-body">
              <Ring value={s!.percent} size={96} stroke={8} kind={s!.gcode_state === 'PAUSE' ? 'warn' : ''}>{Math.round(s!.percent)}%</Ring>
              <div className="grow"><b className="big-num">{remaining(s!.remaining_min)}</b><br /><span className="muted">Layer {s!.layer} of {s!.total_layers}</span></div>
            </div>
          ) : <p className="muted">{s?.online ? 'No print in progress.' : 'Offline.'}</p>}
          {s?.online && (
            <>
              <div className="temps big">
                <span className="stat"><small>Nozzle</small><b>{Math.round(s.nozzle)}°</b><small>target {Math.round(s.nozzle_target)}°</small></span>
                <span className="stat"><small>Bed</small><b>{Math.round(s.bed)}°</b><small>target {Math.round(s.bed_target)}°</small></span>
                {s.chamber !== null && <span className="stat"><small>Chamber</small><b>{Math.round(s.chamber)}°</b><small>&nbsp;</small></span>}
              </div>
              {s.problems.map((p) => (
                <div key={p.code} className={'notice ' + (p.severe ? 'bad' : 'warn')}>{p.text || 'The printer reports a problem. Check its screen.'} <small>({p.code})</small></div>
              ))}
              <div className="controls">
                {s.gcode_state === 'PAUSE'
                  ? <button className="primary" onClick={() => cmd('resume')}>Resume</button>
                  : <button disabled={s.gcode_state !== 'RUNNING'} onClick={() => cmd('pause')}>Pause</button>}
                <button className="danger" disabled={!active} onClick={() => confirm(`Stop the print on ${printer.name}? It cannot be resumed.`) && cmd('stop')}>Stop</button>
                <button onClick={() => cmd('light', !s.light)}>Light {s.light ? 'off' : 'on'}</button>
                <label className="inline">Speed
                  <select value={s.speed_level} disabled={!active} onChange={(e) => cmd('speed', Number(e.target.value))}>
                    <option value={1}>Silent</option><option value={2}>Standard</option><option value={3}>Sport</option><option value={4}>Ludicrous</option>
                  </select>
                </label>
              </div>
            </>
          )}
        </section>
      </div>
      <section className="panel">
        <div className="row"><h3>Filament slots</h3>{s?.ams.map((a) => a.humidity !== '' && a.humidity != null ? <span key={a.id} className="muted" title="Humidity level reported by the AMS, from 5 (dry) to 1 (humid)">AMS {String.fromCharCode(65 + a.id)} dryness {a.humidity}/5{Number(a.humidity) <= 2 ? <> <Badge kind="warn">Humid</Badge></> : null}</span> : null)}</div>
        {!trays.length && <p className="muted">{s?.online ? 'No AMS or spool information reported yet.' : 'Connect the printer to see its filament slots.'}</p>}
        <div className="grid slots">
          {trays.map((t) => {
            const spool = spools.find((x) => x.printer_id === id && x.ams_id === t.ams_id && x.tray_id === t.tray_id);
            return (
              <button key={`${t.ams_id}-${t.tray_id}`} className={'slot' + (trayNow === `${t.ams_id}-${t.tray_id}` ? ' in-use' : '')} onClick={() => setSlot(t)}>
                <span className="slot-color" style={{ background: t.type ? t.color : 'transparent' }} />
                <b>{slotName(t.ams_id, t.tray_id)}</b>
                <span>{t.type ? `${t.name || t.type}${t.remain >= 0 ? ` · ${t.remain}%` : ''}` : 'Empty'}</span>
                <small className={spool ? '' : 'muted'}>{spool ? `${[spool.brand, spool.color_name].filter(Boolean).join(' ') || spool.material} · ${grams(spool.remaining_g)}` : 'No spool linked'}</small>
              </button>
            );
          })}
        </div>
      </section>
      {slot && <SlotModal printerId={id} tray={slot} spools={spools} onClose={() => setSlot(null)} reload={reloadSpools} />}
      {editing && (
        <FormModal title="Edit printer" fields={printerFields(true)} initial={{ ...printer, access_code: '' }} onClose={() => setEditing(false)}
          onSave={(v) => put(`/printers/${id}`, v).then(reload)}
          onDelete={() => del(`/printers/${id}`).then(() => { location.hash = '#/printers'; })}>
          <p className="muted">Timelapse and the picture check keep the camera connected for the whole print, so the camera view in Bambu Studio or Handy will not work meanwhile. The picture check is a simple comparison of camera frames and can raise false alarms.{printer.plug_type && printer.plug_host ? <> <button type="button" className="small" onClick={() => attempt(() => api(`/printers/${id}/plug`).then((r) => notify(`The plug answers. Its meter shows ${r.kwh.toFixed(2)} kWh.`)))}>Test the plug</button></> : null}</p>
        </FormModal>
      )}
    </>
  );
}
