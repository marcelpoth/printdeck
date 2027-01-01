import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { all, get, run, tx, PHOTOS_DIR } from './db.ts';
import { buildRow, buildUsing, describe, freeStock, queueMissing, setEconomy, startBuild, stopBuild, syncBuild } from './builds.ts';
import { setProblem } from './costs.ts';
import { deleteFile } from './library.ts';
import { platesOf } from './plates.ts';
import { createProject, currentFiles, mergeProjects, rootOf, saveSet, setLabel, setLines, setParts, versionsOf } from './projects.ts';
import { syncOrder } from './flow.ts';
import { listTodos } from './todos.ts';

const fail = (code: number, message: string) => Object.assign(new Error(message), { statusCode: code });
const projectRow = (id: any) => get('SELECT * FROM projects WHERE id = ?', id) ?? (() => { throw fail(404, 'Project not found'); })();
const setRow = (id: any) => get('SELECT * FROM sets WHERE id = ?', id) ?? (() => { throw fail(404, 'This list no longer exists'); })();

export const STAGES = ['idea', 'testing', 'ready', 'published', 'retired'];
const TEXTS: Record<string, number> = { description: 20_000, category: 60, tags: 500, link: 1000, licence: 120, location: 120 };

/** Checks and stores the attributes of a project that are given. */
function saveProject(id: number, b: any) {
  const set: Record<string, any> = {};
  if (b.name !== undefined) {
    set.name = String(b.name ?? '').trim().slice(0, 200);
    if (!set.name) throw fail(400, 'Please fill in "name"');
  }
  for (const [k, max] of Object.entries(TEXTS)) if (b[k] !== undefined) set[k] = String(b[k] ?? '').trim().slice(0, max) || null;
  if (set.link && !/^https?:\/\//i.test(set.link)) throw fail(400, 'The link must start with http:// or https://');
  if (b.stage !== undefined) {
    if (b.stage && !STAGES.includes(b.stage)) throw fail(400, 'Unknown status');
    set.stage = b.stage || null;
  }
  if (b.cover_id !== undefined) {
    if (b.cover_id && !get('SELECT 1 FROM photos WHERE id = ? AND project_id = ?', b.cover_id, id)) throw fail(400, 'That photo is not in this project');
    set.cover_id = b.cover_id || null;
  }
  const keys = Object.keys(set);
  if (keys.length) run(`UPDATE projects SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...Object.values(set), id);
}

const cover = (p: any, files: any[]): string | null => {
  if (p.cover_id) return `/api/photos/${p.cover_id}`;
  const file = files.find((f) => f.printable && f.thumb) ?? files.find((f) => f.thumb);
  return file ? `/api/files/${file.id}/thumb` : null;
};
const HISTORY = "FROM jobs j LEFT JOIN files f ON f.id = j.file_id LEFT JOIN builds b ON b.id = j.build_id WHERE COALESCE(b.project_id, f.project_id) = ? AND j.status IN ('done', 'failed', 'cancelled')";

/** One row of the library: a project with the figures of its main list. */
function summary(p: any) {
  const files = currentFiles(p.id);
  const sets = all('SELECT * FROM sets WHERE project_id = ? ORDER BY position, id', p.id);
  const main = sets[0];
  const lines = main ? setLines(main) : [];
  const filaments = new Map<string, { type: string; color: string }>();
  for (const f of lines.flatMap((l) => l.data?.filaments ?? [])) filaments.set(`${f.type}|${f.color}`, { type: f.type, color: f.color });
  const prints = get(`SELECT COUNT(*) n, COALESCE(SUM(j.status = 'done'), 0) done, COALESCE(SUM(j.status = 'failed'), 0) failed, MAX(j.finished_at) last ${HISTORY}`, p.id);
  const builds = all("SELECT * FROM builds WHERE project_id = ? AND status = 'active'", p.id).map(describe);
  return {
    ...p, cover: cover(p, files), file_count: files.length, file_names: files.map((f) => f.name), kinds: [...new Set(files.map((f) => (f.printable ? 'sliced' : f.kind)))],
    printable: files.some((f) => f.printable), version: Math.max(0, ...files.map((f) => f.version)),
    updated_at: [p.created_at, ...files.map((f) => f.created_at)].sort().pop(),
    plates: lines.length, filaments: [...filaments.values()], sets: sets.length, stock: sets.reduce((a, s) => a + s.stock, 0), price: main?.price ?? null,
    ...(main ? setEconomy(main) : {}), prints: prints.done, failed: prints.failed, finished: prints.n, last_printed: prints.last,
    building: builds.length ? { done: builds.reduce((a, b) => a + b.plates_done, 0), needed: builds.reduce((a, b) => a + b.plates_needed, 0), missing: builds.reduce((a, b) => a + b.missing, 0) } : null,
  };
}
const describeSet = (s: any) => ({ ...s, auto: !!s.auto, items: setLines(s).map((l) => ({ ...l, data: undefined, hours: (l.data?.prediction_s ?? 0) / 3600, grams: l.data?.weight_g ?? 0 })), parts: setParts(s.id), problem: setProblem(s), free: freeStock(s), ...setEconomy(s) });

/** The kind of a picture, from its first bytes. */
function imageType(data: Buffer): string | null {
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

export function projectRoutes(app: any) {
  app.get('/api/projects', async () => all('SELECT * FROM projects ORDER BY name COLLATE NOCASE').map(summary));
  app.post('/api/projects', async (req: any) => tx(() => {
    const id = createProject(String(req.body?.name ?? '').trim() || (() => { throw fail(400, 'Please fill in "name"'); })());
    saveProject(id, req.body);
    return { id };
  }));
  app.get('/api/projects/:id', async (req: any) => {
    const p = projectRow(req.params.id);
    const jobs = all(`SELECT j.id, j.name, j.status, j.finished_at, j.duration_s, j.filament_g, j.total_cost, j.fail_reason, j.snapshot IS NOT NULL has_snapshot, b.number build_number ${HISTORY} ORDER BY j.finished_at DESC LIMIT 100`, p.id);
    return {
      ...summary(p),
      files: currentFiles(p.id).map((f) => ({
        ...f, path: undefined, thumb: !!f.thumb, plates: platesOf(f),
        versions: versionsOf(rootOf(f)).map((v) => ({
          id: v.id, name: v.name, version: v.version, version_note: v.version_note, is_current: !!v.is_current, size: v.size, created_at: v.created_at,
          printed: get("SELECT COUNT(*) n FROM jobs WHERE file_id = ? AND status = 'done'", v.id).n,
        })),
      })),
      sets: all('SELECT * FROM sets WHERE project_id = ? ORDER BY position, id', p.id).map(describeSet),
      builds: all("SELECT * FROM builds WHERE project_id = ? ORDER BY status != 'active', id DESC LIMIT 100", p.id).map(describe),
      photos: all('SELECT id, created_at FROM photos WHERE project_id = ? ORDER BY id DESC', p.id),
      todos: listTodos().filter((t: any) => t.project_id === p.id),
      jobs,
    };
  });
  app.put('/api/projects/:id', async (req: any) => (saveProject(projectRow(req.params.id).id, req.body ?? {}), { ok: true }));
  // Deletes the project with its files and photos. The print history stays.
  app.delete('/api/projects/:id', async (req: any) => {
    const p = projectRow(req.params.id);
    if (get("SELECT 1 FROM builds WHERE project_id = ? AND status = 'active'", p.id)) throw fail(400, 'This project has a build under way. Stop the build first.');
    if (get("SELECT 1 FROM jobs j JOIN files f ON f.id = j.file_id WHERE f.project_id = ? AND j.status IN ('queued', 'starting', 'printing')", p.id)) throw fail(400, 'A file in this project is printing or in the queue. Remove it from the queue first.');
    for (const s of all('SELECT * FROM sets WHERE project_id = ?', p.id)) checkOrders(s);
    const photos = all('SELECT path FROM photos WHERE project_id = ?', p.id);
    const files = all('SELECT * FROM files WHERE project_id = ?', p.id);
    if (files.some((f) => buildUsing(f.id))) throw fail(400, 'A build in another project is being printed from a file in this one. Finish or stop that build first.');
    run('DELETE FROM projects WHERE id = ?', p.id);
    for (const f of files) deleteFile(f);
    for (const x of photos) fs.rmSync(x.path, { force: true });
    return { ok: true };
  });
  app.post('/api/projects/:id/merge', async (req: any) => (mergeProjects(Number(req.params.id), Number(req.body?.into)), { ok: true }));

  // ---------- Photos ----------
  app.post('/api/projects/:id/photos', async (req: any) => {
    const p = projectRow(req.params.id);
    const ids: number[] = [];
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      const data = await part.toBuffer();
      const type = imageType(data);
      if (!type) throw fail(400, 'Use JPEG, PNG or WebP pictures');
      const target = path.join(PHOTOS_DIR, `${Date.now()}-${randomBytes(4).toString('hex')}.${type.split('/')[1]}`);
      fs.writeFileSync(target, data);
      ids.push(Number(run('INSERT INTO photos (project_id, path, type) VALUES (?, ?, ?)', p.id, target, type).lastInsertRowid));
    }
    if (!ids.length) throw fail(400, 'No picture received');
    if (!p.cover_id) run('UPDATE projects SET cover_id = ? WHERE id = ?', ids[0], p.id);
    return { ids };
  });
  app.get('/api/photos/:id', async (req: any, reply: any) => {
    const photo = get('SELECT * FROM photos WHERE id = ?', req.params.id);
    if (!photo || !fs.existsSync(photo.path)) throw fail(404, 'Photo not found');
    return reply.header('Content-Type', photo.type).header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, max-age=86400').send(fs.createReadStream(photo.path));
  });
  app.delete('/api/photos/:id', async (req: any) => {
    const photo = get('SELECT * FROM photos WHERE id = ?', req.params.id);
    if (!photo) throw fail(404, 'Photo not found');
    run('DELETE FROM photos WHERE id = ?', photo.id);
    run('UPDATE projects SET cover_id = (SELECT MAX(id) FROM photos WHERE project_id = projects.id) WHERE cover_id = ?', photo.id);
    fs.rmSync(photo.path, { force: true });
    return { ok: true };
  });

  // ---------- Sets: what makes one complete product ----------
  const checkOrders = (set: any) => {
    const order = get("SELECT o.number FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.set_id = ? AND o.status NOT IN ('delivered', 'cancelled') LIMIT 1", set.id);
    if (order) throw fail(400, `Order ${order.number} asks for “${setLabel(set)}”. Change or finish that order first.`);
  };
  app.get('/api/sets', async () => all('SELECT s.* FROM sets s JOIN projects p ON p.id = s.project_id ORDER BY p.name COLLATE NOCASE, s.position, s.id')
    .map((s) => ({ id: s.id, project_id: s.project_id, label: setLabel(s), price: s.price, stock: s.stock, free: freeStock(s), problem: setProblem(s) })));
  app.post('/api/projects/:id/sets', async (req: any) => ({ id: saveSet(projectRow(req.params.id).id, null, req.body ?? {}) }));
  app.put('/api/sets/:id', async (req: any) => {
    const s = setRow(req.params.id);
    saveSet(s.project_id, s.id, req.body ?? {});
    return { ok: true };
  });
  app.delete('/api/sets/:id', async (req: any) => {
    const s = setRow(req.params.id);
    if (get('SELECT COUNT(*) n FROM sets WHERE project_id = ?', s.project_id).n < 2) throw fail(400, 'A project needs at least one complete print. Change this one instead.');
    if (get("SELECT 1 FROM builds WHERE set_id = ? AND status = 'active'", s.id)) throw fail(400, 'A build of this is under way. Stop the build first.');
    checkOrders(s);
    run('DELETE FROM sets WHERE id = ?', s.id);
    return { ok: true };
  });

  // ---------- Builds ----------
  app.post('/api/sets/:id/builds', async (req: any) => tx(() => startBuild(setRow(req.params.id), Number(req.body?.qty ?? 1), { printer_id: Number(req.body?.printer_id) || null })));
  app.post('/api/builds/:id/queue', async (req: any) => {
    const b = buildRow(req.params.id);
    if (b.status !== 'active') throw fail(400, 'This build has already ended');
    return { added: tx(() => queueMissing(b)) };
  });
  // Plates that were already printed before the build, so they are not printed again.
  app.put('/api/builds/:id', async (req: any) => {
    const b = buildRow(req.params.id);
    if (b.status !== 'active') throw fail(400, 'This build has already ended');
    const items = JSON.parse(b.items);
    const have = Number(req.body?.have);
    const item = items[Number(req.body?.item)];
    if (!item || !Number.isInteger(have) || have < 0 || have > item.need) throw fail(400, 'Enter a whole number, no higher than what is needed');
    item.have = have;
    tx(() => {
      run('UPDATE builds SET items = ? WHERE id = ?', JSON.stringify(items), b.id);
      // Queued prints that are no longer needed go, the last ones first.
      const now = describe(buildRow(b.id)).items[Number(req.body.item)];
      const spare = now.done + now.waiting - now.need;
      if (spare > 0) run("DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE build_id = ? AND build_item = ? AND status = 'queued' ORDER BY position DESC, id DESC LIMIT ?)", b.id, Number(req.body.item), spare);
      syncBuild(b.id);
      syncOrder(b.order_id);
    });
    return { ok: true };
  });
  app.post('/api/builds/:id/stop', async (req: any) => tx(() => {
    const b = buildRow(req.params.id);
    const r = stopBuild(b);
    syncOrder(b.order_id);
    return r;
  }));
}
