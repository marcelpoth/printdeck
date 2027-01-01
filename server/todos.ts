import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import { addColumn, all, get, run, tx, db } from './db.ts';
import { addFile, cleanName, storagePath } from './library.ts';
import { makeVersion } from './projects.ts';

// Things to do that are not a print job: test a new model, check its fit, photograph it, publish it.
// They are added by hand, or taken in from a batch file: a zip named *.todo.zip that holds todos.json and,
// optionally, the model files the to-dos refer to.
db.exec(`CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY, ref TEXT UNIQUE, title TEXT NOT NULL, source TEXT, due_date TEXT, details TEXT,
  steps TEXT NOT NULL DEFAULT '[]', plates TEXT NOT NULL DEFAULT '[]', notes TEXT,
  file_id INTEGER REFERENCES files(id) ON DELETE SET NULL, done_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
addColumn('todos', 'project_id', 'INTEGER REFERENCES projects(id) ON DELETE SET NULL');

export interface Step { group: string; text: string; done: boolean }
export interface TodoPlate { name: string; hours: number; grams: number }

const MAX_JSON = 5 * 1024 * 1024;
const MAX_ITEMS = 500;
const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
const text = (v: any, max = 500) => String(v ?? '').trim().slice(0, max);
const date = (v: any) => {
  const s = text(v);
  if (!s) return null;
  if (!/^\d{4}-\d\d-\d\d$/.test(s) || Number.isNaN(Date.parse(s))) throw bad(`"${s}" is not a date in the form 2027-01-31`);
  return s;
};
const steps = (v: any): Step[] => (Array.isArray(v) ? v : []).slice(0, 200)
  .map((s) => ({ group: text(s?.group, 80), text: text(typeof s === 'string' ? s : s?.text), done: !!s?.done })).filter((s) => s.text);
const plates = (v: any): TodoPlate[] => (Array.isArray(v) ? v : []).slice(0, 100)
  .map((p) => ({ name: text(p?.name, 120), hours: Number(p?.hours) || 0, grams: Number(p?.grams) || 0 }));

export const isTodoBundle = (name: string) => /\.todo\.zip$/i.test(name);

const SELECT = `SELECT t.*, f.name file_name, f.thumb, COALESCE(f.project_id, t.project_id) project_id, p.name project_name
  FROM todos t LEFT JOIN files f ON f.id = t.file_id LEFT JOIN projects p ON p.id = COALESCE(f.project_id, t.project_id)`;
const shape = (t: any) => ({ ...t, steps: JSON.parse(t.steps), plates: JSON.parse(t.plates), thumb: !!t.thumb });
export const listTodos = () => all(`${SELECT} ORDER BY t.done_at IS NOT NULL, t.done_at DESC, t.due_date IS NULL, t.due_date, t.id`).map(shape);
/** Open to-dos that are overdue or due within a week. */
export const todosDue = () => all("SELECT id, title, due_date FROM todos WHERE done_at IS NULL AND due_date <= date('now', '+7 days') ORDER BY due_date");

/** Creates a to-do, or changes the given fields of an existing one. */
export function saveTodo(id: any, body: any): number {
  const b = body ?? {};
  const set: Record<string, any> = {};
  if (b.title !== undefined || id == null) {
    set.title = text(b.title, 200);
    if (!set.title) throw bad('Please fill in "title"');
  }
  if (b.due_date !== undefined) set.due_date = date(b.due_date);
  if (b.details !== undefined) set.details = text(b.details, 20_000) || null;
  if (b.notes !== undefined) set.notes = text(b.notes, 20_000) || null;
  if (b.steps !== undefined) set.steps = JSON.stringify(steps(b.steps));
  if (b.project_id !== undefined) set.project_id = Number(b.project_id) || null;
  if (b.done !== undefined) set.done_at = b.done ? new Date().toISOString() : null;
  const keys = Object.keys(set);
  if (id == null) return Number(run(`INSERT INTO todos (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, ...Object.values(set)).lastInsertRowid);
  if (!get('SELECT 1 FROM todos WHERE id = ?', id)) throw Object.assign(new Error('Not found'), { statusCode: 404 });
  if (keys.length) run(`UPDATE todos SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...Object.values(set), id);
  return Number(id);
}

/** Goes through a zip one entry at a time. */
function readZip(file: string, visit: (entry: yauzl.Entry, open: () => Promise<NodeJS.ReadableStream>) => Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(bad('This is not a valid zip file'));
      const stop = (e: any) => { zip.close(); reject(e); };
      zip.on('error', stop);
      zip.on('end', () => resolve());
      zip.on('entry', (entry: yauzl.Entry) => {
        const open = () => new Promise<NodeJS.ReadableStream>((ok, no) => zip.openReadStream(entry, (e, s) => (e || !s ? no(e) : ok(s))));
        visit(entry, open).then(() => zip.readEntry(), stop);
      });
      zip.readEntry();
    });
  });
}

/**
 * Takes in a batch file. A to-do that was imported before (same "ref") is updated in place: ticked steps, notes and
 * the done mark are kept, so the same or a newer batch file can be imported again without making duplicates.
 */
export async function importTodos(zipPath: string, maxFile: number): Promise<{ added: number; updated: number; files: number }> {
  let json: Buffer | null = null;
  await readZip(zipPath, async (entry, open) => {
    if (entry.fileName !== 'todos.json') return;
    if (entry.uncompressedSize > MAX_JSON) throw bad('todos.json is too large');
    const chunks: Buffer[] = [];
    for await (const c of await open()) chunks.push(c as Buffer);
    json = Buffer.concat(chunks);
  });
  if (!json) throw bad('There is no todos.json in this file');
  let data: any;
  try { data = JSON.parse((json as Buffer).toString('utf8')); } catch { throw bad('todos.json could not be read'); }
  if (!Array.isArray(data?.todos) || data.todos.length > MAX_ITEMS) throw bad('todos.json has no usable list of to-dos');

  // Check everything before anything is stored.
  const items = data.todos.map((t: any) => {
    const ref = text(t?.ref, 200), title = text(t?.title, 200);
    if (!ref || !title) throw bad('Every to-do needs a ref and a title');
    return { ref, title, source: text(t.source ?? data.source, 120) || null, due_date: date(t.due_date), details: text(t.details, 20_000) || null, steps: steps(t.steps), plates: plates(t.plates), file: text(t.file, 300) };
  });
  if (new Set(items.map((t: any) => t.ref)).size !== items.length) throw bad('Two to-dos in this file have the same ref');

  const wanted = new Set<string>(items.map((t: any) => t.file).filter(Boolean));
  const stored = new Map<string, string>();
  try {
    await readZip(zipPath, async (entry, open) => {
      if (!wanted.has(entry.fileName) || stored.has(entry.fileName)) return;
      if (entry.uncompressedSize > maxFile) throw bad(`${cleanName(entry.fileName)} is larger than the upload limit`);
      const target = storagePath(cleanName(entry.fileName));
      stored.set(entry.fileName, target);
      await pipeline(await open(), fs.createWriteStream(target));
    });
    for (const name of wanted) if (!stored.has(name)) throw bad(`${cleanName(name)} is missing from the batch file`);
  } catch (e) {
    for (const f of stored.values()) fs.rmSync(f, { force: true });
    throw e;
  }

  const fileIds = new Map<string, number>();
  let files = 0;
  for (const [entryName, target] of stored) {
    const name = cleanName(entryName);
    const before = get('SELECT f.* FROM files f JOIN todos t ON t.file_id = f.id WHERE f.name = ? AND t.ref IN (SELECT value FROM json_each(?)) LIMIT 1', name, JSON.stringify(items.filter((t: any) => t.file === entryName).map((t: any) => t.ref)));
    if (before && fs.existsSync(before.path) && fs.readFileSync(before.path).equals(fs.readFileSync(target))) {
      fs.rmSync(target, { force: true });
      fileIds.set(entryName, before.id);
      continue;
    }
    const id = await addFile(target, name, before?.project_id ?? null);
    if (before) makeVersion(id, before);
    fileIds.set(entryName, id);
    files++;
  }

  let added = 0, updated = 0;
  tx(() => {
    for (const t of items) {
      const old = get('SELECT * FROM todos WHERE ref = ?', t.ref);
      const ticked = new Set((old ? JSON.parse(old.steps) as Step[] : []).filter((s) => s.done).map((s) => `${s.group}\n${s.text}`));
      const merged = JSON.stringify(t.steps.map((s: Step) => ({ ...s, done: s.done || ticked.has(`${s.group}\n${s.text}`) })));
      const fileId = t.file ? fileIds.get(t.file)! : old?.file_id ?? null;
      if (old) {
        run('UPDATE todos SET title = ?, source = ?, due_date = ?, details = ?, steps = ?, plates = ?, file_id = ? WHERE id = ?', t.title, t.source, t.due_date, t.details, merged, JSON.stringify(t.plates), fileId, old.id);
        updated++;
      } else {
        run('INSERT INTO todos (ref, title, source, due_date, details, steps, plates, file_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', t.ref, t.title, t.source, t.due_date, t.details, merged, JSON.stringify(t.plates), fileId);
        added++;
      }
    }
  });
  return { added, updated, files };
}
