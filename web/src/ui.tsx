import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { attempt } from './api';
import { Icon } from './icons';

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={'modal' + (wide ? ' wide' : '')} role="dialog" aria-label={title}>
        <header>
          <h2>{title}</h2>
          <button className="icon" onClick={onClose} aria-label="Close">✕</button>
        </header>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

export interface Field {
  key: string; label: string; type?: 'text' | 'number' | 'select' | 'textarea' | 'color' | 'date' | 'checkbox' | 'password';
  options?: { value: any; label: string }[]; required?: boolean; hint?: string; full?: boolean; step?: string; placeholder?: string;
}

export function Fields({ fields, values, onChange }: { fields: Field[]; values: any; onChange: (v: any) => void }) {
  const set = (k: string, v: any) => onChange({ ...values, [k]: v });
  return (
    <div className="fields">
      {fields.map((f) => {
        const v = values[f.key] ?? '';
        const common = { id: 'f-' + f.key, required: f.required, placeholder: f.placeholder };
        return (
          <label key={f.key} className={f.full || f.type === 'textarea' ? 'full' : ''}>
            {f.type !== 'checkbox' && <span>{f.label}</span>}
            {f.type === 'select' ? (
              <select {...common} value={v} onChange={(e) => set(f.key, e.target.value)}>
                {!f.required && <option value="">–</option>}
                {f.options!.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            ) : f.type === 'textarea' ? (
              <textarea {...common} rows={3} value={v} onChange={(e) => set(f.key, e.target.value)} />
            ) : f.type === 'checkbox' ? (
              <span className="check"><input type="checkbox" checked={!!v} onChange={(e) => set(f.key, e.target.checked ? 1 : 0)} /> {f.label}</span>
            ) : (
              <input {...common} type={f.type ?? 'text'} step={f.step ?? (f.type === 'number' ? 'any' : undefined)} value={v}
                onChange={(e) => set(f.key, f.type === 'number' && e.target.value !== '' ? Number(e.target.value) : e.target.value)} />
            )}
            {f.hint && <small>{f.hint}</small>}
          </label>
        );
      })}
    </div>
  );
}

export function FormModal({ title, fields, initial, onSave, onClose, onDelete, children, saveLabel }: {
  title: string; fields: Field[]; initial: any; onSave: (v: any) => Promise<any>; onClose: () => void;
  onDelete?: () => Promise<any>; children?: ReactNode; saveLabel?: string;
}) {
  const [values, setValues] = useState(initial);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={title} onClose={onClose}>
      <form onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        if (await attempt(() => onSave(values))) onClose();
        else setBusy(false);
      }}>
        <Fields fields={fields} values={values} onChange={setValues} />
        {children}
        <footer>
          {onDelete && (
            <button type="button" className="danger ghost" onClick={async () => confirm('Delete this? This cannot be undone.') && (await attempt(onDelete)) && onClose()}>Delete</button>
          )}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy}>{saveLabel ?? 'Save'}</button>
        </footer>
      </form>
    </Modal>
  );
}

export const Swatch = ({ color }: { color?: string | null }) => <span className="swatch" style={{ background: color || 'transparent' }} />;

export const Badge = ({ kind, children }: { kind?: string; children: ReactNode }) => <span className={'badge ' + (kind ?? '')}>{children}</span>;

export const STATUS_KIND: Record<string, string> = {
  done: 'ok', failed: 'bad', cancelled: 'muted', printing: 'info', starting: 'info', queued: 'muted',
  quote: 'muted', accepted: 'info', in_progress: 'info', delivered: 'ok',
  RUNNING: 'info', PREPARE: 'info', SLICING: 'info', PAUSE: 'warn', FINISH: 'ok', FAILED: 'bad', IDLE: 'muted', OFFLINE: 'bad', UNKNOWN: 'muted',
};
export const STATUS_LABEL: Record<string, string> = {
  done: 'Done', failed: 'Failed', cancelled: 'Cancelled', printing: 'Printing', starting: 'Starting', queued: 'Queued',
  quote: 'Quote', accepted: 'Accepted', in_progress: 'In progress', delivered: 'Delivered',
};
export const Status = ({ value }: { value: string }) => <Badge kind={STATUS_KIND[value]}>{STATUS_LABEL[value] ?? value}</Badge>;

export const Empty = ({ children }: { children: ReactNode }) => <div className="empty"><span className="empty-icon"><Icon name="empty" size={24} /></span><div>{children}</div></div>;

/** A circular gauge. With `color` it doubles as a picture of a spool: the arc is the filament that is left. */
export function Ring({ value, size = 56, stroke = 6, color, kind, children }: { value: number; size?: number; stroke?: number; color?: string | null; kind?: string; children?: ReactNode }) {
  const r = (size - stroke) / 2 - 1;
  const c = 2 * Math.PI * r;
  const dash = { strokeDasharray: c, strokeDashoffset: c * (1 - Math.max(0, Math.min(100, value)) / 100) };
  const circle = { cx: size / 2, cy: size / 2, r, fill: 'none', transform: `rotate(-90 ${size / 2} ${size / 2})` };
  return (
    <span className={'ring ' + (kind ?? '')} style={{ width: size, height: size }}>
      <svg width={size} height={size} aria-hidden="true">
        <circle {...circle} className="ring-bg" strokeWidth={stroke} />
        {color && <circle {...circle} {...dash} className="ring-edge" strokeWidth={stroke + 2} />}
        <circle {...circle} {...dash} className="ring-fg" strokeWidth={stroke} strokeLinecap={color ? 'butt' : 'round'} style={color ? { stroke: color } : undefined} />
      </svg>
      {children != null && <span className="ring-label">{children}</span>}
    </span>
  );
}

export const Bar = ({ value, kind }: { value: number; kind?: string }) => (
  <div className={'bar ' + (kind ?? '')}><div style={{ width: `${Math.max(0, Math.min(100, value))}%` }} /></div>
);

export function Tabs({ tabs, value, onChange }: { tabs: [string, string][]; value: string; onChange: (v: string) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map(([k, label]) => (
        <button key={k} role="tab" aria-selected={k === value} className={k === value ? 'active' : ''} onClick={() => onChange(k)}>{label}</button>
      ))}
    </div>
  );
}

/** A search box above a list, with further filters beside it. */
export function Finder({ value, onChange, placeholder, children }: { value: string; onChange: (v: string) => void; placeholder: string; children?: ReactNode }) {
  return <div className="spool-tools"><input type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} />{children}</div>;
}
/** Whether every word of the search is somewhere in these values. */
export const finds = (q: string, ...values: any[]) => {
  const text = values.filter((v) => v != null).join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).every((w) => text.includes(w));
};

export function PageHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="page-head">
      <h1>{title}</h1>
      <div className="actions">{children}</div>
    </div>
  );
}
