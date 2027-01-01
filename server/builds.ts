import { all, get, run, getSetting } from './db.ts';
import { queueFile } from './library.ts';
import { printsFor, setLines, setParts } from './projects.ts';
import { estimateSet, partsEach, realCost, setProblem } from './costs.ts';

// A build is one go at making a number of complete products. It keeps the plates, file versions and prices
// it started with, and adds the products to the stock when every plate has been printed.
const fail = (code: number, message: string) => Object.assign(new Error(message), { statusCode: code });

interface Item { file_id: number; version: number; name: string; plate: number; plate_count: number; qty: number; pieces: number; need: number; have: number }
const WAITING = "('queued', 'starting', 'printing')";

export const buildRow = (id: any) => get('SELECT * FROM builds WHERE id = ?', id) ?? (() => { throw fail(404, 'Build not found'); })();

/** The build under way that is being printed from this version of a file, if any. */
export const buildUsing = (fileId: number): any =>
  all("SELECT * FROM builds WHERE status = 'active'").find((b) => JSON.parse(b.items).some((i: Item) => i.file_id === fileId)) ?? null;

/** For every plate of a build: how many are needed, printed, waiting and missing. */
export function progress(build: any) {
  const counts = all(`SELECT build_item, SUM(status = 'done') done, SUM(status IN ${WAITING}) waiting, SUM(status = 'failed') failed FROM jobs WHERE build_id = ? GROUP BY build_item`, build.id);
  return (JSON.parse(build.items) as Item[]).map((item, i) => {
    const c = counts.find((x) => x.build_item === i);
    const done = item.have + (c?.done ?? 0);
    const waiting = c?.waiting ?? 0;
    return { ...item, done, waiting, failed: c?.failed ?? 0, missing: Math.max(0, item.need - done - waiting) };
  });
}
/** How many products the printed plates are enough for. */
const completeFrom = (build: any, items: ReturnType<typeof progress>) =>
  Math.min(build.qty, ...items.map((i) => (i.done >= i.need ? build.qty : Math.floor((i.done * i.pieces) / i.qty + 1e-9))));

export function describe(build: any) {
  const items = progress(build);
  const cost = get('SELECT COALESCE(SUM(total_cost), 0) c FROM jobs WHERE build_id = ?', build.id).c;
  const complete = build.status === 'active' ? completeFrom(build, items) : build.made;
  return {
    ...build, items, parts: JSON.parse(build.parts), parts_taken: undefined, complete,
    plates_done: items.reduce((a, i) => a + Math.min(i.done, i.need), 0), plates_needed: items.reduce((a, i) => a + i.need, 0),
    missing: build.status === 'active' ? items.reduce((a, i) => a + i.missing, 0) : 0, waiting: items.reduce((a, i) => a + i.waiting, 0),
    cost: cost + partsEach(build) * (build.status === 'active' ? build.qty : build.made),
    order_number: build.order_id ? get('SELECT number FROM orders WHERE id = ?', build.order_id)?.number : null,
  };
}

/** Queues the plates a build still misses, one complete product after the other. Returns how many prints were added. */
export function queueMissing(build: any, printerId: number | null = null): number {
  const items = progress(build);
  const left = items.map((i) => i.missing);
  // What one product needs of each plate: at least one print, so every round makes progress.
  const round = items.map((i) => Math.max(1, Math.round(i.need / build.qty)));
  let added = 0;
  while (left.some((n) => n > 0)) {
    items.forEach((item, i) => {
      for (let n = Math.min(round[i], left[i]); n > 0; n--) {
        if (!get('SELECT 1 FROM files WHERE id = ?', item.file_id)) throw fail(400, `The file for ${item.name} is no longer in the library`);
        queueFile(item.file_id, { plate: item.plate, order_id: build.order_id, printer_id: printerId, build_id: build.id, build_item: i });
        left[i]--;
        added++;
      }
    });
  }
  return added;
}

/** Starts making complete products: notes what they need and queues the plates. */
export function startBuild(set: any, qty: number, extra: { order_id?: number | null; printer_id?: number | null } = {}): { id: number; number: number; added: number } {
  if (!Number.isInteger(qty) || qty < 1 || qty > 500) throw fail(400, 'Choose how many to make, from 1 to 500');
  const problem = setProblem(set);
  if (problem) throw fail(400, problem);
  const version = (id: number) => get('SELECT version FROM files WHERE id = ?', id).version;
  const items: Item[] = setLines(set).map((l) => ({
    file_id: l.file_id!, version: version(l.file_id!), name: l.name, plate: l.plate, plate_count: l.plate_count, qty: l.qty, pieces: l.pieces, need: printsFor(l, qty), have: 0,
  }));
  const prints = items.reduce((a, i) => a + i.need, 0);
  if (prints > 1000) throw fail(400, `That would add ${prints} prints to the queue. Make fewer at a time.`);
  const parts = setParts(set.id).map((p) => ({ part_id: p.part_id, name: p.name, qty: p.qty, price: p.price }));
  const number = get('SELECT COALESCE(MAX(number), 0) + 1 n FROM builds WHERE project_id = ?', set.project_id).n;
  const id = Number(run('INSERT INTO builds (number, project_id, set_id, set_name, order_id, qty, items, parts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    number, set.project_id, set.id, set.name, extra.order_id ?? null, qty, JSON.stringify(items), JSON.stringify(parts)).lastInsertRowid);
  return { id, number, added: queueMissing(buildRow(id), extra.printer_id ?? null) };
}

/** Ends a build: the finished products go into stock, and the bought parts they used are taken out of it. */
function close(build: any, made: number, status: 'done' | 'stopped') {
  run('UPDATE sets SET stock = stock + ? WHERE id = ?', made, build.set_id);
  const taken = made ? JSON.parse(build.parts).flatMap((p: any) => {
    const qty = Math.min(get('SELECT qty FROM parts WHERE id = ?', p.part_id)?.qty ?? 0, p.qty * made);
    run('UPDATE parts SET qty = qty - ? WHERE id = ?', qty, p.part_id);
    return qty > 0 ? [{ part_id: p.part_id, qty }] : [];
  }) : [];
  run('UPDATE builds SET status = ?, made = ?, parts_taken = ?, finished_at = ? WHERE id = ?', status, made, JSON.stringify(taken), new Date().toISOString(), build.id);
  takeFromStock(build.order_id);
}

/**
 * Finishes a build once all its plates are printed. With `reopen`, a finished build whose print turned out
 * to have failed is opened again, and what it added to the stock is taken back.
 */
export function syncBuild(id: number | null, reopen = false) {
  const build = id ? get('SELECT * FROM builds WHERE id = ?', id) : null;
  if (!build) return;
  const ready = progress(build).every((i) => i.done >= i.need);
  if (build.status === 'active' && ready) close(build, build.qty, 'done');
  else if (build.status === 'done' && reopen && !ready) {
    run('UPDATE sets SET stock = MAX(0, stock - ?) WHERE id = ?', build.made, build.set_id);
    for (const p of JSON.parse(build.parts_taken)) run('UPDATE parts SET qty = qty + ? WHERE id = ?', p.qty, p.part_id);
    run("UPDATE builds SET status = 'active', made = 0, parts_taken = '[]', finished_at = NULL WHERE id = ?", build.id);
  }
}

/** Stops a build: its queued prints are removed, and the products that are already complete go into stock. */
export function stopBuild(build: any): { made: number; removed: number } {
  if (build.status !== 'active') throw fail(400, 'This build has already ended');
  if (get("SELECT 1 FROM jobs WHERE build_id = ? AND status IN ('starting', 'printing')", build.id)) throw fail(400, 'A plate of this build is printing. Wait for it to finish, or stop the print first.');
  const made = completeFrom(build, progress(build));
  const removed = Number(run("DELETE FROM jobs WHERE build_id = ? AND status = 'queued'", build.id).changes);
  close(build, made, 'stopped');
  return { made, removed };
}

// ---------- Stock and orders ----------
const OPEN = "('accepted', 'in_progress', 'done')"; // ordered, not yet handed over

/** The complete products an order asks for, and how many of them are made, set aside from stock or under way. */
export function orderSets(orderId: number) {
  return all('SELECT set_id, SUM(qty) qty FROM order_items WHERE order_id = ? AND set_id IS NOT NULL GROUP BY set_id', orderId).map((i) => ({
    set_id: i.set_id as number, qty: Math.ceil(i.qty),
    ready: (get('SELECT qty FROM reservations WHERE order_id = ? AND set_id = ?', orderId, i.set_id)?.qty ?? 0)
      + get("SELECT COALESCE(SUM(made), 0) n FROM builds WHERE order_id = ? AND set_id = ? AND status != 'active'", orderId, i.set_id).n,
    underway: get("SELECT COALESCE(SUM(qty), 0) n FROM builds WHERE order_id = ? AND set_id = ? AND status = 'active'", orderId, i.set_id).n,
  }));
}

/** Products in stock that no open order is waiting for. */
export function freeStock(set: any): number {
  const promised = all(`SELECT DISTINCT i.order_id FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.set_id = ? AND o.status IN ${OPEN}`, set.id)
    .reduce((n, o) => n + orderSets(o.order_id).filter((s) => s.set_id === set.id).reduce((a, s) => a + Math.min(s.qty, s.ready), 0), 0);
  return Math.max(0, set.stock - promised);
}

/** Covers what an order asks for: first from stock, then with builds. Returns what was set aside and queued. */
export function supplyOrder(orderId: number): { added: number; from_stock: number } {
  let added = 0, from_stock = 0;
  for (const b of all("SELECT * FROM builds WHERE order_id = ? AND status = 'active'", orderId)) added += queueMissing(b);
  for (const s of orderSets(orderId)) {
    const lack = s.qty - s.ready - s.underway;
    if (lack <= 0) continue;
    const set = get('SELECT * FROM sets WHERE id = ?', s.set_id);
    const take = Math.min(lack, Math.floor(freeStock(set)));
    if (take > 0) {
      run('INSERT INTO reservations (order_id, set_id, qty, unit_cost) VALUES (?, ?, ?, ?) ON CONFLICT (order_id, set_id) DO UPDATE SET qty = qty + excluded.qty', orderId, set.id, take, realCost(set.id)?.each ?? estimateSet(set).cost);
      from_stock += take;
    }
    if (lack > take) added += startBuild(set, lack - take, { order_id: orderId }).added;
  }
  return { added, from_stock };
}

/** A delivered order takes its products out of stock. If it turns out not to be delivered, they are put back. */
export function takeFromStock(orderId: number | null) {
  const order = orderId ? get('SELECT id, status, stock_taken FROM orders WHERE id = ?', orderId) : null;
  if (!order) return;
  const taken: Record<string, number> = JSON.parse(order.stock_taken || '{}');
  const wanted = new Map(order.status === 'delivered' ? orderSets(order.id).map((s) => [s.set_id, s.qty]) : []);
  for (const id of new Set([...Object.keys(taken).map(Number), ...wanted.keys()])) {
    const set = get('SELECT stock FROM sets WHERE id = ?', id);
    const change = Math.min(set?.stock ?? 0, (wanted.get(id) ?? 0) - (taken[id] ?? 0)); // below zero: back into stock
    run('UPDATE sets SET stock = stock - ? WHERE id = ?', change, id);
    taken[id] = (taken[id] ?? 0) + change;
    if (!taken[id]) delete taken[id];
  }
  run('UPDATE orders SET stock_taken = ? WHERE id = ?', Object.keys(taken).length ? JSON.stringify(taken) : null, order.id);
}

/** The cost of an order that is not in its prints: bought parts in its builds, and products taken from stock. */
export const orderExtraCost = (orderId: number): number =>
  all('SELECT * FROM builds WHERE order_id = ?', orderId).reduce((a, b) => a + partsEach(b) * (b.status === 'active' ? b.qty : b.made), 0)
  + get('SELECT COALESCE(SUM(qty * unit_cost), 0) c FROM reservations WHERE order_id = ?', orderId).c;

/** The cost and margin of one complete product, for the project page. */
export function setEconomy(set: any) {
  const e = estimateSet(set);
  const real = realCost(set.id);
  const cost = real?.each ?? e.cost;
  return {
    hours: e.hours, grams: e.grams, prints: e.prints, estimated_cost: e.cost, real_cost: real?.each ?? null, real_from: real?.made ?? 0,
    margin: set.price != null ? set.price - cost : null, suggested_price: cost * (1 + Number(getSetting('markup_pct') || 0) / 100),
  };
}
