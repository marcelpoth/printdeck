import { all, get, run, getSetting } from './db.ts';
import { orderSets, supplyOrder } from './builds.ts';
import { platesOf } from './plates.ts';
import { readinessOn, startJob } from './queue.ts';

/** The first job in the queue that could start on this printer right now. Scheduled jobs wait for their time. */
export function nextJobFor(printer: any): { job: any; mapping: number[] } | null {
  for (const job of all("SELECT * FROM jobs WHERE status = 'queued' AND start_at IS NULL AND (printer_id IS NULL OR printer_id = ?) ORDER BY position, id", printer.id)) {
    const r = readinessOn(job, printer);
    if (r.status === 'ready') return { job, mapping: r.mapping };
    if (r.status === 'busy' || r.status === 'offline') return null;
  }
  return null;
}

/** Of several printers that could start a job now: the closest colour match, then the least used printer. */
export function bestPrinter<T extends { score: number; hours: number; id: number }>(candidates: T[]): T | null {
  return [...candidates].sort((a, b) => a.score - b.score || a.hours - b.hours || a.id - b.id)[0] ?? null;
}

/**
 * Which queued jobs to start on which of the given free printers, in queue order.
 * A job without a chosen printer goes to the printer whose loaded filament matches best.
 */
export function planStarts(free: any[]): { job: any; printer: any; mapping: number[] }[] {
  const left = new Map<number, any>(free.map((p) => [p.id, p]));
  const out: { job: any; printer: any; mapping: number[] }[] = [];
  for (const job of all("SELECT * FROM jobs WHERE status = 'queued' AND start_at IS NULL ORDER BY position, id")) {
    if (!left.size) break;
    const candidates = [...left.values()]
      .filter((p) => job.printer_id == null || job.printer_id === p.id)
      .map((p) => ({ id: p.id, hours: Number(p.print_hours) || 0, r: readinessOn(job, p) }))
      .filter((c) => c.r.status === 'ready')
      .map((c) => ({ ...c, score: c.r.score }));
    const pick = bestPrinter(candidates);
    if (!pick) continue;
    out.push({ job, printer: left.get(pick.id), mapping: pick.r.mapping });
    left.delete(pick.id);
  }
  return out;
}

/** Records that the build plate was emptied, and optionally starts the next job that is ready. */
export async function plateCleared(printer: any, startNext: boolean): Promise<{ started: string | null }> {
  run('UPDATE printers SET plate_clear = 1 WHERE id = ?', printer.id);
  if (!startNext) return { started: null };
  const next = nextJobFor(printer);
  if (!next) return { started: null };
  await startJob(next.job, printer.id, next.mapping, JSON.parse(next.job.options || 'null') ?? { bed_levelling: 1 });
  return { started: next.job.name };
}

/** Address of the page where a finished print is confirmed and the plate marked clear, if the app's address is known. */
export function clearLink(printerId: number): string | undefined {
  const base = (getSetting('app_url') || '').replace(/\/+$/, '');
  return base ? `${base}/#/clear/${printerId}` : undefined;
}

/**
 * Keeps an accepted order's status in step with its prints: in progress once one has started,
 * done when nothing is waiting or printing and enough prints have succeeded.
 */
export function syncOrder(orderId: number | null) {
  if (!orderId) return;
  const order = get('SELECT * FROM orders WHERE id = ?', orderId);
  if (!order || !['accepted', 'in_progress'].includes(order.status)) return;
  const jobs = all('SELECT status, finished_at, build_id FROM jobs WHERE order_id = ? ORDER BY finished_at', orderId);
  const count = (...s: string[]) => jobs.filter((j) => s.includes(j.status)).length;
  const waiting = count('queued', 'starting', 'printing');
  const done = count('done');
  // What the order asks for: its complete products, and every plate of its items that have a file, else every print linked to it.
  const sets = orderSets(orderId);
  const wanted = all('SELECT i.qty, i.plate, f.plates FROM order_items i JOIN files f ON f.id = i.file_id WHERE i.order_id = ?', orderId)
    .reduce((n, i) => n + i.qty * (i.plate ? 1 : platesOf(i).length || 1), 0);
  const loose = jobs.filter((j) => j.build_id == null && j.status === 'done').length;
  const enough = sets.every((s) => s.ready >= s.qty) && (wanted ? loose >= wanted : sets.length > 0 || done > 0);
  const lastFinished = jobs.filter((j) => j.finished_at).pop();
  let status = order.status;
  if (!waiting && enough && (sets.length > 0 || lastFinished?.status === 'done')) status = 'done';
  else if (count('starting', 'printing', 'done', 'failed') > 0) status = 'in_progress';
  if (status !== order.status) run('UPDATE orders SET status = ? WHERE id = ?', status, orderId);
}

/** Gets what an order still needs: complete products from stock or as builds, and for items with a file the missing copies of each plate. */
export function queueOrder(orderId: number, queue: (fileId: number, extra: any) => number): { added: number; from_stock: number } {
  let { added, from_stock } = supplyOrder(orderId);
  for (const item of all('SELECT * FROM order_items WHERE order_id = ? AND file_id IS NOT NULL', orderId)) {
    const file = get('SELECT printable, plates FROM files WHERE id = ?', item.file_id);
    if (!file?.printable) continue;
    const indexes = platesOf(file).map((p) => p.index);
    const missing = (item.plate ? [item.plate] : indexes).map((plate) => {
      const have = get("SELECT COUNT(*) n FROM jobs WHERE order_id = ? AND build_id IS NULL AND file_id = ? AND (plate = ? OR ?) AND status NOT IN ('failed', 'cancelled')", orderId, item.file_id, plate, indexes.length < 2).n;
      return { plate, copies: Math.round(item.qty) - have };
    });
    added += queueCopies(missing, (plate) => queue(item.file_id, { order_id: orderId, plate }));
  }
  return { added, from_stock };
}

/** Queues the missing copies of each plate, one complete set after the other. Returns how many prints were added. */
export function queueCopies(missing: { plate: number; copies: number }[], add: (plate: number) => void): number {
  let added = 0;
  const most = Math.max(0, ...missing.map((m) => m.copies));
  for (let left = most; left > 0; left--) for (const m of missing) if (m.copies >= left) { add(m.plate); added++; }
  return added;
}

/** Finds printers, spools, files, prints and orders by text. */
export function search(q: string) {
  const like = `%${q.replace(/[%_]/g, '')}%`;
  const out: { type: string; title: string; detail: string; href: string }[] = [];
  const add = (type: string, rows: any[], f: (r: any) => [string, string, string]) => rows.forEach((r) => { const [title, detail, href] = f(r); out.push({ type, title, detail: detail || '', href }); });
  add('Printer', all('SELECT id, name, model FROM printers WHERE name LIKE ? OR model LIKE ? LIMIT 5', like, like), (r) => [r.name, r.model, `#/printers/${r.id}`]);
  add('Spool', all("SELECT * FROM spools WHERE archived = 0 AND (COALESCE(brand,'') || ' ' || material || ' ' || COALESCE(name,'') || ' ' || COALESCE(color_name,'') || ' ' || COALESCE(location,'')) LIKE ? ORDER BY id DESC LIMIT 6", like),
    (r) => [[r.brand, r.name || r.material, r.color_name].filter(Boolean).join(' '), `${Math.round(r.remaining_g)} g left${r.location ? ' · ' + r.location : ''}`, `#/filament/spool/${r.id}`]);
  add('Project', all("SELECT id, name, category, tags FROM projects WHERE (name || ' ' || COALESCE(category, '') || ' ' || COALESCE(tags, '') || ' ' || COALESCE(description, '')) LIKE ? ORDER BY name LIKE ? DESC, id DESC LIMIT 8", like, like), (r) => [r.name, [r.category, r.tags].filter(Boolean).join(' · '), `#/library/project/${r.id}`]);
  add('File', all("SELECT f.id, f.name, f.kind, f.project_id, p.name project FROM files f JOIN projects p ON p.id = f.project_id WHERE f.is_current = 1 AND f.name LIKE ? ORDER BY f.id DESC LIMIT 6", like), (r) => [r.name, `${r.kind.toUpperCase()} · ${r.project}`, `#/library/project/${r.project_id}`]);
  add('Print', all("SELECT j.id, j.name, j.status, p.name printer FROM jobs j LEFT JOIN printers p ON p.id = j.printer_id WHERE j.name LIKE ? ORDER BY j.id DESC LIMIT 6", like), (r) => [r.name, [r.status, r.printer].filter(Boolean).join(' · '), `#/prints/job/${r.id}`]);
  add('Order', all("SELECT o.id, o.number, o.title, c.name customer FROM orders o LEFT JOIN customers c ON c.id = o.customer_id WHERE o.title LIKE ? OR o.number LIKE ? OR c.name LIKE ? ORDER BY o.id DESC LIMIT 6", like, like, like),
    (r) => [`${r.number} ${r.title}`, r.customer, `#/orders/${r.id}`]);
  add('To-do', all('SELECT id, title, source FROM todos WHERE title LIKE ? OR source LIKE ? ORDER BY done_at IS NOT NULL, id DESC LIMIT 6', like, like), (r) => [r.title, r.source, `#/todo/${r.id}`]);
  return out;
}
