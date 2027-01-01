import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, tx, db, BACKUP_DIR, DATA_DIR } from './db.ts';
import { platesOf } from './plates.ts';
import type { Plate } from './threemf.ts';

const fail = (code: number, message: string) => Object.assign(new Error(message), { statusCode: code });

// ---------- Names ----------
/** A file's name without its ending: "Lamp.gcode.3mf" and "Lamp.stl" are both "Lamp". */
export const stem = (name: string) => name.replace(/(\.gcode)?\.[a-z0-9]{1,6}$/i, '').trim() || name;
// Names slicers and CAD programs give by themselves say nothing about what the file is, so they never link two files.
const GENERIC = /^(plate|untitled|model|object|file|project|part|body|test|assembly|unnamed)?[ _-]*\d*$/i;
const isGeneric = (name: string) => GENERIC.test(stem(name));
const same = (a: string, b: string) => stem(a).toLowerCase() === stem(b).toLowerCase();
/** Files with the same name and use are versions of each other: a model and its sliced file are not. */
const use = (f: { kind: string; printable: number | boolean }) => (f.printable ? 'sliced' : f.kind);

// ---------- Files and their versions ----------
/** The number that all versions of a file share: that of the first one. */
export const rootOf = (f: any): number => f.version_of ?? f.id;
const FAMILY = 'COALESCE(version_of, id)';
export const versionsOf = (root: number) => all(`SELECT * FROM files WHERE ${FAMILY} = ? ORDER BY version DESC, id DESC`, root);
export const currentFile = (root: number) => get(`SELECT * FROM files WHERE ${FAMILY} = ? AND is_current = 1`, root);
export const currentFiles = (projectId: number) => all('SELECT * FROM files WHERE project_id = ? AND is_current = 1 ORDER BY name COLLATE NOCASE, id', projectId);

/** The newest version of a file with this name and use, in one project or anywhere. */
export function sameFile(file: { name: string; kind: string; printable: number | boolean }, projectId: number | null): any {
  if (isGeneric(file.name)) return null;
  const rows = projectId ? currentFiles(projectId) : all('SELECT * FROM files WHERE is_current = 1');
  return rows.filter((f) => same(f.name, file.name) && use(f) === use(file)).sort((a, b) => b.id - a.id)[0] ?? null;
}

export function makeCurrent(file: any) {
  run(`UPDATE files SET is_current = (id = ?) WHERE ${FAMILY} = ?`, file.id, rootOf(file));
}

/** Turns a newly added file into the next version of another one. */
export function makeVersion(id: number, old: any, note: string | null = null, current = true): number {
  const root = rootOf(old);
  const version = get(`SELECT MAX(version) + 1 v FROM files WHERE ${FAMILY} = ?`, root).v;
  run('UPDATE files SET version_of = ?, version = ?, version_note = ?, project_id = ?, tags = ?, notes = ?, project_qty = ?, is_current = 0 WHERE id = ?',
    root, version, note, old.project_id, old.tags, old.notes, old.project_qty, id);
  if (current) makeCurrent({ id, version_of: root });
  return version;
}

// ---------- Projects ----------
/** Several comma-separated lists of tags as one, each tag once. */
const joinTags = (lists: (string | null)[]) => [...new Map(lists.flatMap((l) => (l ?? '').split(',')).map((t) => t.trim()).filter(Boolean).reverse().map((t) => [t.toLowerCase(), t])).values()].reverse().join(', ') || null;

export function createProject(name: string, description: string | null = null, auto = false): number {
  const id = Number(run('INSERT INTO projects (name, description, auto) VALUES (?, ?, ?)', name, description, auto).lastInsertRowid);
  run("INSERT INTO sets (project_id, name, auto) VALUES (?, 'Complete', 1)", id);
  return id;
}

/** The project with this file's name, or with a file of that name. */
function projectNamed(name: string): number | null {
  if (!isGeneric(name)) {
    const file = all('SELECT name, project_id FROM files WHERE project_id IS NOT NULL ORDER BY id DESC').find((f) => same(f.name, name));
    if (file) return file.project_id;
    const project = get('SELECT id FROM projects WHERE name = ? COLLATE NOCASE', stem(name));
    if (project) return project.id;
  }
  return null;
}
/** The project a new file belongs in: the one with its name, or a new one. */
export const projectFor = (name: string): number => projectNamed(name) ?? createProject(stem(name), null, true);

/** Removes a project that was made for a file, once that file is gone and nothing else was added to it. */
export function dropIfEmpty(projectId: number | null) {
  const p = projectId ? get('SELECT * FROM projects WHERE id = ?', projectId) : null;
  if (!p?.auto || ['description', 'category', 'stage', 'tags', 'link', 'licence', 'location'].some((k) => p[k])) return;
  const used = get(`SELECT EXISTS (SELECT 1 FROM files WHERE project_id = ?1) OR EXISTS (SELECT 1 FROM builds WHERE project_id = ?1)
    OR EXISTS (SELECT 1 FROM photos WHERE project_id = ?1) OR EXISTS (SELECT 1 FROM todos WHERE project_id = ?1)
    OR EXISTS (SELECT 1 FROM sets WHERE project_id = ?1 AND (stock > 0 OR price IS NOT NULL OR id IN (SELECT set_id FROM order_items WHERE set_id IS NOT NULL))) used`, projectId).used;
  if (!used) run('DELETE FROM projects WHERE id = ?', projectId);
}

/** Moves a file with all its versions. Sets in the project it leaves no longer include it. */
export function moveFile(file: any, projectId: number | null) {
  if (projectId && !get('SELECT 1 FROM projects WHERE id = ?', projectId)) throw fail(400, 'That project no longer exists');
  const target = projectId ?? createProject(stem(file.name), null, true);
  if (target === file.project_id) return;
  run(`UPDATE files SET project_id = ? WHERE ${FAMILY} = ?`, target, rootOf(file));
  run('DELETE FROM set_items WHERE file_root = ? AND set_id IN (SELECT id FROM sets WHERE project_id = ?)', rootOf(file), file.project_id);
  dropIfEmpty(file.project_id);
}

/** Puts everything in one project into another, and removes the first. */
export function mergeProjects(from: number, into: number) {
  const [a, b] = [from, into].map((id) => get('SELECT * FROM projects WHERE id = ?', id));
  if (!a || !b) throw fail(404, 'Project not found');
  if (a.id === b.id) throw fail(400, 'Choose another project to merge with');
  tx(() => {
    for (const s of all('SELECT * FROM sets WHERE project_id = ?', a.id)) {
      const used = s.stock > 0 || s.price != null || get('SELECT EXISTS (SELECT 1 FROM builds WHERE set_id = ?1) OR EXISTS (SELECT 1 FROM order_items WHERE set_id = ?1) OR EXISTS (SELECT 1 FROM set_parts WHERE set_id = ?1) u', s.id).u;
      // "Every plate in the project" would come to mean something else, so a list that is in use is written out first.
      if (s.auto && !used) { run('DELETE FROM sets WHERE id = ?', s.id); continue; }
      if (s.auto) writeOut(s);
      run('UPDATE sets SET project_id = ?, position = (SELECT MAX(position) + 1 FROM sets WHERE project_id = ?), name = ? WHERE id = ?', b.id, b.id, s.name === 'Complete' ? a.name : s.name, s.id);
    }
    run('UPDATE files SET project_id = ? WHERE project_id = ?', b.id, a.id);
    run('UPDATE photos SET project_id = ? WHERE project_id = ?', b.id, a.id);
    run('UPDATE todos SET project_id = ? WHERE project_id = ?', b.id, a.id);
    let number = get('SELECT COALESCE(MAX(number), 0) n FROM builds WHERE project_id = ?', b.id).n;
    for (const x of all('SELECT id FROM builds WHERE project_id = ? ORDER BY number', a.id)) run('UPDATE builds SET project_id = ?, number = ? WHERE id = ?', b.id, ++number, x.id);
    run('UPDATE projects SET tags = ?, category = COALESCE(category, ?), stage = COALESCE(stage, ?), link = COALESCE(link, ?), licence = COALESCE(licence, ?), location = COALESCE(location, ?), cover_id = COALESCE(cover_id, ?) WHERE id = ?',
      joinTags([b.tags, a.tags]), a.category, a.stage, a.link, a.licence, a.location, a.cover_id, b.id);
    if (a.description) run('UPDATE projects SET description = ? WHERE id = ?', [b.description, a.description].filter(Boolean).join('\n\n'), b.id);
    run('DELETE FROM projects WHERE id = ?', a.id);
  });
}

// ---------- Sets: what makes one complete product ----------
export interface Line { file_root: number; file_id: number | null; name: string; plate: number; plate_count: number; qty: number; pieces: number; data: Plate | null; problem: string | null }

const line = (file: any, plate: number, qty: number, pieces: number): Line => {
  const plates = platesOf(file);
  const data = plates.find((p) => p.index === plate) ?? null;
  return {
    file_root: rootOf(file), file_id: file.id, name: stem(file.name), plate, plate_count: plates.length, qty, pieces, data,
    problem: data ? null : file.printable ? `Plate ${plate} is not in version ${file.version} of ${file.name}` : `Version ${file.version} of ${file.name} is not sliced`,
  };
};

/** The plates in a set, as they are in the versions in use. An automatic set holds every plate in the project. */
export function setLines(set: any): Line[] {
  if (set.auto) return currentFiles(set.project_id).filter((f) => f.printable && f.project_qty > 0).flatMap((f) => platesOf(f).map((p) => line(f, p.index, f.project_qty, 1)));
  return all('SELECT * FROM set_items WHERE set_id = ? ORDER BY id', set.id).flatMap((i) => {
    const file = currentFile(i.file_root);
    return file ? [line(file, i.plate, i.qty, i.pieces)] : [];
  });
}
export const setParts = (setId: number) =>
  all('SELECT s.part_id, s.qty, p.name, p.price, p.qty stock FROM set_parts s JOIN parts p ON p.id = s.part_id WHERE s.set_id = ? ORDER BY p.name', setId);

/** How many times a plate has to be printed for this many complete products. */
export const printsFor = (l: { qty: number; pieces: number }, copies: number) => Math.ceil((copies * l.qty) / (l.pieces || 1) - 1e-9);

/** Turns "every plate in the project" into a list that no longer changes with the project. */
function writeOut(set: any) {
  for (const l of setLines(set)) run('INSERT INTO set_items (set_id, file_root, plate, qty, pieces) VALUES (?, ?, ?, ?, ?)', set.id, l.file_root, l.plate, l.qty, l.pieces);
  run('UPDATE sets SET auto = 0 WHERE id = ?', set.id);
}

const amount = (v: any, what: string, whole = false) => {
  const n = Number(v);
  if (!(n > 0) || n > 10_000 || (whole && !Number.isInteger(n))) throw fail(400, `${what} must be ${whole ? 'a whole number' : 'a number'} above 0`);
  return n;
};
/** Creates a set (id is null) or changes the given parts of one. */
export function saveSet(projectId: number, id: number | null, b: any): number {
  return tx(() => {
    const name = b.name === undefined ? undefined : String(b.name).trim().slice(0, 120);
    if (name === '' || (id == null && !name)) throw fail(400, 'Please fill in "name"');
    const set = id ?? Number(run('INSERT INTO sets (project_id, name, position) VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM sets WHERE project_id = ?))', projectId, name, projectId).lastInsertRowid);
    if (name) run('UPDATE sets SET name = ? WHERE id = ?', name, set);
    if (b.main) run('UPDATE sets SET position = (SELECT MIN(position) - 1 FROM sets WHERE project_id = ?) WHERE id = ?', projectId, set);
    if (b.price !== undefined) {
      if (b.price !== null && b.price !== '' && !(Number(b.price) >= 0)) throw fail(400, 'The price must be a number');
      run('UPDATE sets SET price = ? WHERE id = ?', b.price === null || b.price === '' ? null : Number(b.price), set);
    }
    if (b.stock !== undefined) {
      if (!Number.isInteger(Number(b.stock)) || Number(b.stock) < 0) throw fail(400, 'The stock must be a whole number');
      run('UPDATE sets SET stock = ? WHERE id = ?', Number(b.stock), set);
    }
    if (b.auto || Array.isArray(b.items)) {
      run('DELETE FROM set_items WHERE set_id = ?', set);
      run('UPDATE sets SET auto = ? WHERE id = ?', !!b.auto, set);
    }
    if (!b.auto && Array.isArray(b.items)) {
      for (const i of b.items) {
        const file = currentFile(Number(i.file_root));
        if (file?.project_id !== projectId) throw fail(400, 'A file in this list is not in the project');
        if (!platesOf(file).some((p) => p.index === Number(i.plate))) throw fail(400, `${file.name} has no plate ${i.plate}`);
        run('INSERT INTO set_items (set_id, file_root, plate, qty, pieces) VALUES (?, ?, ?, ?, ?)', set, rootOf(file), Number(i.plate), amount(i.qty ?? 1, 'The number needed'), amount(i.pieces ?? 1, 'Pieces per plate', true));
      }
    }
    if (Array.isArray(b.parts)) {
      run('DELETE FROM set_parts WHERE set_id = ?', set);
      for (const p of b.parts) {
        if (!get('SELECT 1 FROM parts WHERE id = ?', p.part_id)) throw fail(400, 'A part in this list is no longer in your parts stock');
        run('INSERT INTO set_parts (set_id, part_id, qty) VALUES (?, ?, ?) ON CONFLICT (set_id, part_id) DO UPDATE SET qty = qty + excluded.qty', set, p.part_id, amount(p.qty ?? 1, 'The number of a part'));
      }
    }
    return set;
  });
}

/** What a set is called where projects are mixed: the project's name, and the set's when the project has several. */
export const setLabel = (set: any) => {
  const project = get('SELECT name, (SELECT COUNT(*) FROM sets WHERE project_id = projects.id) n FROM projects WHERE id = ?', set.project_id);
  return project.n > 1 ? `${project.name}: ${set.name}` : project.name;
};

// ---------- Moving an older library into projects ----------
/**
 * Runs once, the first time this version starts: keeps a copy of the database, then gives every file a project.
 * Files already in a project stay in it. The rest are put together by name, and those with the same name and use become versions.
 */
export function moveLibraryToProjects() {
  if (get('PRAGMA user_version').user_version >= 1) return;
  const files = get('SELECT COUNT(*) n FROM files').n;
  if (files || get('SELECT COUNT(*) n FROM projects').n) {
    const copy = (dir: string) => {
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, 'printdeck-before-projects.db');
      if (fs.existsSync(target)) return target; // from an earlier try: the older copy is the one to keep
      const part = `${target}.part`;
      fs.rmSync(part, { force: true });
      db.exec(`VACUUM INTO '${part.replace(/'/g, "''")}'`);
      fs.renameSync(part, target);
      return target;
    };
    let target: string;
    try { target = copy(BACKUP_DIR); } catch { target = copy(DATA_DIR); }
    console.log(`Moving the library into projects. The database as it was is kept in ${target}`);
  }
  tx(() => {
    for (const p of all('SELECT id FROM projects WHERE id NOT IN (SELECT project_id FROM sets)')) run("INSERT INTO sets (project_id, name, auto) VALUES (?, 'Complete', 1)", p.id);
    const families = all(`SELECT DISTINCT ${FAMILY} root FROM files ORDER BY root`).map((r) => versionsOf(r.root));
    // The newest version is the one in use, and decides the project for all of them.
    for (const [newest, ...older] of families) {
      makeCurrent(newest);
      const project = newest.project_id ?? older.find((f) => f.project_id)?.project_id ?? null;
      run(`UPDATE files SET project_id = ? WHERE ${FAMILY} = ?`, project, rootOf(newest));
      newest.project_id = project;
    }
    for (const family of families) {
      const newest = family[0];
      if (newest.project_id) continue;
      // Any of its versions' names will do: they are often called "Lamp v2" and the like.
      const project = family.map((f) => projectNamed(f.name)).find(Boolean) ?? createProject(stem(family[family.length - 1].name), null, true);
      const twin = family.map((f) => sameFile(f, project)).find(Boolean);
      run(`UPDATE files SET project_id = ? WHERE ${FAMILY} = ?`, project, rootOf(newest));
      // Oldest first, so the version numbers follow the order the files were added in.
      if (twin) for (const f of [...family].reverse()) makeVersion(f.id, twin, f.version_note);
    }
    // Tags describe what a model is, so they now belong to the project.
    for (const p of all('SELECT id FROM projects')) run('UPDATE projects SET tags = ? WHERE id = ?', joinTags(all('SELECT tags FROM files WHERE project_id = ?', p.id).map((f) => f.tags)), p.id);
    db.exec('PRAGMA user_version = 1');
  });
}
