import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { all, get, run, tx, db, getSettings, getSetting, setSetting, DATA_DIR, FILES_DIR, THUMBS_DIR } from './db.ts';
import { printers, ACTIVE_STATES } from './bambu.ts';
import { cameraFrame, cameraProblem, stopCamera } from './camera.ts';
import { parse3mf } from './threemf.ts';
import { notify, channelNames } from './notify.ts';
import { loadErrorTexts } from './errors.ts';
import { readiness, startJob, runSchedule, syncSpools, wrongModel } from './queue.ts';
import { addFile, cleanName, deleteFile, placeFile, storagePath, queueFile, scanInbox, plateImage, readSlicedFor, INBOX_DIR } from './library.ts';
import { makeCurrent, makeVersion, moveFile, moveLibraryToProjects } from './projects.ts';
import { buildUsing, orderExtraCost, progress, syncBuild, takeFromStock } from './builds.ts';
import { projectRoutes } from './project-routes.ts';
import { quote } from './costs.ts';
import { cleanChoices, pickPlates, platesOf, printName } from './plates.ts';
import { nextJobFor, plateCleared, syncOrder, queueOrder, search } from './flow.ts';
import { orderPdf } from './pdf.ts';
import { startExtras, haSync, haStatus, plugEnergy, validPlugHost, PLUG_TYPES, spoolsToDry, dryLimits, listBackups, runBackup, BACKUP_DIR } from './extras.ts';
import { importTodos, isTodoBundle, listTodos, saveTodo, todosDue } from './todos.ts';
import { jobPlate, trackState, expireStarting, finalizeJob, setJobFilaments, recalcCosts, requestCancel } from './jobs.ts';

const PORT = Number(process.env.PORT || 8080);
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_MB || 2048) * 1024 * 1024;
const WEB_DIR = path.resolve(import.meta.dirname, '../web/dist');
const SESSION_DAYS = 30;

const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'warn' }, bodyLimit: 5 * 1024 * 1024 });
await app.register(cookie);
await app.register(multipart, { limits: { fileSize: MAX_UPLOAD, files: 20 } });

const fail = (code: number, message: string) => Object.assign(new Error(message), { statusCode: code });
app.setErrorHandler((err: any, _req, reply) => {
  const sqlite = err.code === 'ERR_SQLITE_ERROR';
  const code = err.statusCode || (sqlite ? 400 : 500);
  if (code >= 500) app.log.error(err);
  const missing = /NOT NULL constraint failed: \w+\.(\w+)/.exec(err.message ?? '')?.[1];
  reply.code(code).send({ error: missing ? `Please fill in "${missing.replace(/_/g, ' ')}"` : sqlite ? 'Invalid data: ' + err.message : err.message });
});

// ---------- Auth ----------
const hashPassword = (pw: string, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 64).toString('hex')}`;
const matches = (pw: string, stored?: string) => {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(Buffer.from(hash, 'hex'), scryptSync(pw, salt, 64));
};
const checkPassword = (pw: string) => matches(pw, getSetting('secret_password'));
if (!getSetting('secret_password') && process.env.ADMIN_PASSWORD) setSetting('secret_password', hashPassword(process.env.ADMIN_PASSWORD));

function newSession(reply: any, userId: number | null = null) {
  const token = randomBytes(32).toString('hex');
  run('INSERT INTO sessions (token, expires, user_id) VALUES (?, ?, ?)', token, Date.now() + SESSION_DAYS * 86400_000, userId);
  reply.setCookie('pd_session', token, { path: '/', httpOnly: true, sameSite: 'lax', maxAge: SESSION_DAYS * 86400 });
}
/** Who is signed in: the owner (the first password set up), or an added user with the role "admin" or "viewer". */
function whoIs(req: any): { role: 'admin' | 'viewer'; user_id: number | null; username: string | null } | null {
  const t = req.cookies?.pd_session;
  const s = t ? get('SELECT user_id FROM sessions WHERE token = ? AND expires > ?', t, Date.now()) : null;
  if (!s) return null;
  if (s.user_id == null) return { role: 'admin', user_id: null, username: null };
  const u = get('SELECT id, username, role FROM users WHERE id = ?', s.user_id);
  return u ? { role: u.role === 'admin' ? 'admin' : 'viewer', user_id: u.id, username: u.username } : null;
}
const isAuthed = (req: any) => !!whoIs(req);
// Read-only accounts cannot change anything, and cannot read backups or the list of users.
const ADMIN_ONLY_GET = /^\/api\/(backup|backups|users)(\/|\?|$)/;
// The upload key lets another program on the network add batches of to-dos, and nothing else. Only its hash is stored.
const sha256 = (s: string) => createHash('sha256').update(s).digest();
function hasUploadKey(req: any) {
  const stored = getSetting('secret_upload_key');
  const sent = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
  return !!stored && !!sent && req.method === 'POST' && req.routeOptions?.url === '/api/todos/import' && timingSafeEqual(Buffer.from(stored, 'hex'), sha256(sent));
}
let loginFails: number[] = [];

app.addHook('preHandler', async (req) => {
  if (!req.url.startsWith('/api/') || req.url.startsWith('/api/auth/') || req.url.startsWith('/api/public/')) return;
  if (hasUploadKey(req)) return;
  const who = whoIs(req);
  if (!who) throw fail(401, 'Not signed in');
  if (who.role !== 'admin' && (req.method !== 'GET' || ADMIN_ONLY_GET.test(req.url))) throw fail(403, 'This account can only view. Ask the owner for an account that can make changes.');
});

app.get('/api/auth/status', async (req) => {
  const who = whoIs(req);
  return { setup: !!getSetting('secret_password'), authed: !!who, role: who?.role ?? null, username: who?.username ?? null };
});
app.post('/api/auth/setup', async (req: any, reply) => {
  if (getSetting('secret_password')) throw fail(400, 'A password is already set');
  if (String(req.body?.password || '').length < 8) throw fail(400, 'Use at least 8 characters');
  setSetting('secret_password', hashPassword(req.body.password));
  newSession(reply);
  return { ok: true };
});
app.post('/api/auth/login', async (req: any, reply) => {
  loginFails = loginFails.filter((t) => Date.now() - t < 5 * 60_000);
  if (loginFails.length >= 8) throw fail(429, 'Too many attempts. Try again in a few minutes.');
  const username = String(req.body?.username || '').trim();
  const pw = String(req.body?.password || '');
  const user = username ? get('SELECT id, password FROM users WHERE username = ?', username) : null;
  if (username ? !matches(pw, user?.password) : !checkPassword(pw)) {
    loginFails.push(Date.now());
    throw fail(401, username ? 'Wrong user name or password' : 'Wrong password');
  }
  newSession(reply, user?.id ?? null);
  return { ok: true };
});
app.post('/api/auth/logout', async (req: any, reply) => {
  run('DELETE FROM sessions WHERE token = ?', req.cookies?.pd_session ?? '');
  reply.clearCookie('pd_session', { path: '/' });
  return { ok: true };
});
app.post('/api/password', async (req: any) => {
  const who = whoIs(req)!;
  const stored = who.user_id == null ? getSetting('secret_password') : get('SELECT password FROM users WHERE id = ?', who.user_id)?.password;
  if (!matches(String(req.body?.current || ''), stored)) throw fail(400, 'Current password is wrong');
  if (String(req.body?.password || '').length < 8) throw fail(400, 'Use at least 8 characters');
  if (who.user_id == null) {
    setSetting('secret_password', hashPassword(req.body.password));
    run('DELETE FROM sessions WHERE token != ? AND user_id IS NULL', req.cookies.pd_session);
  } else {
    run('UPDATE users SET password = ? WHERE id = ?', hashPassword(req.body.password), who.user_id);
    run('DELETE FROM sessions WHERE token != ? AND user_id = ?', req.cookies.pd_session, who.user_id);
  }
  return { ok: true };
});
// Extra accounts. Passwords are stored hashed and never sent back.
app.get('/api/users', async () => all('SELECT id, username, role, created_at FROM users ORDER BY username'));
app.post('/api/users', async (req: any) => {
  const b = req.body ?? {};
  const username = String(b.username || '').trim();
  if (!/^[\w.@-]{2,40}$/.test(username)) throw fail(400, 'Use 2 to 40 letters, digits, dots or dashes for the user name');
  if (String(b.password || '').length < 8) throw fail(400, 'Use at least 8 characters for the password');
  if (get('SELECT 1 FROM users WHERE username = ?', username)) throw fail(400, 'That user name is taken');
  return { id: Number(run('INSERT INTO users (username, password, role) VALUES (?, ?, ?)', username, hashPassword(b.password), b.role === 'admin' ? 'admin' : 'viewer').lastInsertRowid) };
});
app.put('/api/users/:id', async (req: any) => {
  const b = req.body ?? {};
  if (b.role) run('UPDATE users SET role = ? WHERE id = ?', b.role === 'admin' ? 'admin' : 'viewer', req.params.id);
  if (b.password) {
    if (String(b.password).length < 8) throw fail(400, 'Use at least 8 characters for the password');
    run('UPDATE users SET password = ? WHERE id = ?', hashPassword(b.password), req.params.id);
    run('DELETE FROM sessions WHERE user_id = ?', req.params.id);
  }
  return { ok: true };
});
app.delete('/api/users/:id', async (req: any) => {
  run('DELETE FROM sessions WHERE user_id = ?', req.params.id);
  run('DELETE FROM users WHERE id = ?', req.params.id);
  return { ok: true };
});

// ---------- Generic CRUD ----------
const pick = (body: any, fields: string[]) => fields.filter((f) => body && body[f] !== undefined);
function insert(table: string, fields: string[], body: any): number {
  const f = pick(body, fields);
  const r = f.length
    ? run(`INSERT INTO ${table} (${f.join(', ')}) VALUES (${f.map(() => '?').join(', ')})`, ...f.map((k) => (body[k] === '' ? null : body[k])))
    : run(`INSERT INTO ${table} DEFAULT VALUES`);
  return Number(r.lastInsertRowid);
}
function update(table: string, fields: string[], id: any, body: any) {
  const f = pick(body, fields);
  if (f.length) run(`UPDATE ${table} SET ${f.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...f.map((k) => (body[k] === '' ? null : body[k])), id);
  if (!get(`SELECT 1 FROM ${table} WHERE id = ?`, id)) throw fail(404, 'Not found');
}
function crud(name: string, table: string, fields: string[], listSql?: string, create?: (body: any) => any) {
  app.get(`/api/${name}`, async () => all(listSql ?? `SELECT * FROM ${table} ORDER BY id DESC`));
  app.post(`/api/${name}`, async (req: any) => (create ? create(req.body) : { id: insert(table, fields, req.body) }));
  app.put(`/api/${name}/:id`, async (req: any) => (update(table, fields, req.params.id, req.body), { ok: true }));
  app.delete(`/api/${name}/:id`, async (req: any) => (run(`DELETE FROM ${table} WHERE id = ?`, req.params.id), { ok: true }));
}

projectRoutes(app);
crud('customers', 'customers', ['name', 'email', 'phone', 'address', 'notes'], 'SELECT * FROM customers ORDER BY name');
crud('parts', 'parts', ['name', 'category', 'qty', 'min_qty', 'price', 'location', 'compatible', 'notes'], 'SELECT * FROM parts ORDER BY category, name');

// ---------- Printers ----------
const PRINTER_FIELDS = ['name', 'model', 'ip', 'serial', 'access_code', 'camera', 'enabled', 'power_watts', 'hourly_rate', 'print_hours', 'notes', 'timelapse', 'watch', 'plug_type', 'plug_host'];
function checkPlug(b: any) {
  if (b?.plug_type && !PLUG_TYPES.includes(b.plug_type)) throw fail(400, 'Unknown kind of smart plug');
  if (b?.plug_host && !validPlugHost(String(b.plug_host).trim())) throw fail(400, 'Enter the plug\'s address as a host name or IP address, without http://');
}
const publicPrinter = (p: any) => ({ ...p, access_code: undefined });
const printerRow = (id: any) => get('SELECT * FROM printers WHERE id = ?', id) ?? (() => { throw fail(404, 'Printer not found'); })();

app.get('/api/printers', async () => all('SELECT * FROM printers ORDER BY name').map(publicPrinter));
app.get('/api/printers/state', async () => printers.states());
// What each printer could print next, for one-click starts.
app.get('/api/printers/next', async () =>
  Object.fromEntries(all('SELECT * FROM printers WHERE enabled = 1').map((p) => {
    const next = nextJobFor(p);
    return [p.id, next ? { id: next.job.id, name: next.job.name } : null];
  })));
app.post('/api/printers/:id/plate-clear', async (req: any) => plateCleared(printerRow(req.params.id), !!req.body?.start_next));
app.get('/api/search', async (req: any) => (String(req.query.q ?? '').trim().length < 2 ? [] : search(String(req.query.q).trim())));
app.post('/api/printers', async (req: any) => {
  for (const f of ['name', 'ip', 'serial', 'access_code']) if (!req.body?.[f]) throw fail(400, `Missing ${f.replace('_', ' ')}`);
  checkPlug(req.body);
  const id = insert('printers', PRINTER_FIELDS, req.body);
  printers.sync(printerRow(id));
  return { id };
});
app.put('/api/printers/:id', async (req: any) => {
  const body = { ...req.body };
  if (!body.access_code) delete body.access_code; // blank means "keep the current code"
  checkPlug(body);
  update('printers', PRINTER_FIELDS, req.params.id, body);
  if (['ip', 'serial', 'access_code', 'enabled', 'model', 'camera'].some((f) => body[f] !== undefined)) {
    stopCamera(Number(req.params.id));
    printers.sync(printerRow(req.params.id));
  } else printers.get(req.params.id).row = printerRow(req.params.id);
  return { ok: true };
});
app.delete('/api/printers/:id', async (req: any) => {
  stopCamera(Number(req.params.id));
  printers.remove(Number(req.params.id));
  run('DELETE FROM printers WHERE id = ?', req.params.id);
  return { ok: true };
});
app.post('/api/printers/:id/command', async (req: any) => {
  const conn = printers.get(req.params.id);
  try {
    conn.command(req.body?.action, req.body?.value);
  } catch (e: any) {
    throw fail(400, e.message);
  }
  if (req.body?.action === 'stop') requestCancel(conn.row.id);
  return { ok: true };
});
app.get('/api/printers/:id/camera.jpg', async (req: any, reply) => {
  const row = printerRow(req.params.id);
  const frame = cameraFrame(row);
  if (!frame) return reply.code(503).send({ error: 'No camera image yet', problem: cameraProblem(row.id) });
  return reply.header('Content-Type', 'image/jpeg').header('Cache-Control', 'no-store').send(frame);
});

// Reads the smart plug once, to check the address.
app.get('/api/printers/:id/plug', async (req: any) => {
  const row = printerRow(req.params.id);
  if (!row.plug_type || !row.plug_host) throw fail(400, 'No smart plug is set for this printer');
  try {
    return { kwh: await plugEnergy(row) };
  } catch (e: any) {
    throw fail(502, `Could not read the plug: ${e.message}`);
  }
});

// Live updates (server-sent events), at most one update per printer per second.
const listeners = new Set<(data: string) => void>();
const dirty = new Set<number>();
printers.on('state', (conn) => {
  try {
    trackState(conn);
    syncSpools(conn);
  } catch (e) {
    app.log.error(e);
  }
  dirty.add(conn.row.id);
});
setInterval(() => {
  if (!dirty.size || !listeners.size) return dirty.clear();
  const states = printers.states().filter((s) => dirty.has(s.id));
  dirty.clear();
  for (const send of listeners) send(JSON.stringify(states));
}, 1000);
setInterval(expireStarting, 30_000);
setInterval(() => scanInbox(async (file, name) => {
  if (!isTodoBundle(name)) return null;
  const r = await importTodos(file, MAX_UPLOAD);
  return `took in "${name}": ${r.added} new to-dos, ${r.updated} updated`;
}), 5000);
setInterval(() => runSchedule().catch((e) => app.log.error(e)), 20_000);

app.get('/api/events', (req, reply) => {
  reply.hijack();
  reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const send = (data: string) => reply.raw.write(`data: ${data}\n\n`);
  send(JSON.stringify(printers.states()));
  listeners.add(send);
  const ping = setInterval(() => reply.raw.write(': ping\n\n'), 25_000);
  req.raw.on('close', () => {
    listeners.delete(send);
    clearInterval(ping);
  });
});

// ---------- Filament ----------
const SPOOL_FIELDS = ['dried_at', 'empty_g', 'buy_url', 'no_reorder', 'brand', 'material', 'name', 'color_name', 'color_hex', 'initial_g', 'remaining_g', 'price', 'low_g', 'location', 'purchased_at', 'notes', 'archived'];
const SPOOL_LIST = `SELECT s.*, p.name printer_name,
  (SELECT MAX(COALESCE(j.finished_at, j.started_at)) FROM job_filaments jf JOIN jobs j ON j.id = jf.job_id WHERE jf.spool_id = s.id AND j.status IN ('done', 'failed', 'cancelled', 'printing')) last_used,
  (SELECT COALESCE(SUM(jf.grams), 0) FROM job_filaments jf JOIN jobs j ON j.id = jf.job_id WHERE jf.spool_id = s.id AND j.status IN ('done', 'failed', 'cancelled') AND datetime(j.finished_at) >= datetime('now', '-30 days')) used_30d
  FROM spools s LEFT JOIN printers p ON p.id = s.printer_id ORDER BY s.archived, s.material, s.brand, s.color_name, s.id`;

// One action on several spools at once.
app.post('/api/spools/bulk', async (req: any) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number))].filter((n: any) => Number.isInteger(n) && n > 0) as number[];
  if (!ids.length) throw fail(400, 'Choose at least one spool');
  if (ids.length > 500) throw fail(400, 'Choose at most 500 spools at a time');
  const marks = ids.map(() => '?').join(',');
  const action = String(req.body?.action ?? '');
  const sql: Record<string, [string, ...any[]]> = {
    archive: [`UPDATE spools SET archived = 1, printer_id = NULL, ams_id = NULL, tray_id = NULL WHERE id IN (${marks})`],
    unarchive: [`UPDATE spools SET archived = 0 WHERE id IN (${marks})`],
    dried: [`UPDATE spools SET dried_at = ? WHERE id IN (${marks})`, new Date().toISOString()],
    location: [`UPDATE spools SET location = ? WHERE id IN (${marks})`, String(req.body?.location ?? '').trim().slice(0, 100) || null],
    delete: [`DELETE FROM spools WHERE id IN (${marks})`],
  };
  if (!Object.hasOwn(sql, action)) throw fail(400, 'Unknown action');
  const [text, ...args] = sql[action];
  tx(() => run(text, ...args, ...ids));
  return { ok: true, count: ids.length };
});

// What a spool has been used for.
app.get('/api/spools/:id/history', async (req: any) => {
  const spool = get('SELECT initial_g, remaining_g FROM spools WHERE id = ?', req.params.id);
  if (!spool) throw fail(404, 'Spool not found');
  const used = `FROM job_filaments jf JOIN jobs j ON j.id = jf.job_id WHERE jf.spool_id = ? AND j.status IN ('done', 'failed', 'cancelled', 'printing')`;
  const sum = get(`SELECT COUNT(DISTINCT j.id) prints, COUNT(DISTINCT CASE WHEN j.status = 'failed' THEN j.id END) failed, COALESCE(SUM(jf.grams), 0) grams, COALESCE(SUM(jf.cost), 0) cost ${used}`, req.params.id);
  const jobs = all(`SELECT j.id, j.name, j.status, j.started_at, j.finished_at, pr.name printer_name, SUM(jf.grams) grams FROM job_filaments jf JOIN jobs j ON j.id = jf.job_id LEFT JOIN printers pr ON pr.id = j.printer_id
    WHERE jf.spool_id = ? AND j.status IN ('done', 'failed', 'cancelled', 'printing') GROUP BY j.id ORDER BY COALESCE(j.finished_at, j.started_at) DESC, j.id DESC LIMIT 15`, req.params.id);
  // Weight that left the spool without a print to explain it (positive), or came back (negative).
  return { ...sum, jobs, unaccounted: spool.initial_g - spool.remaining_g - sum.grams };
});

crud('spools', 'spools', SPOOL_FIELDS, SPOOL_LIST, (body) => {
  // "quantity" adds several identical spools in one go, e.g. a multi-spool order.
  const quantity = Math.round(Number(body?.quantity ?? 1));
  if (!(quantity >= 1 && quantity <= 100)) throw fail(400, 'Enter a number of spools between 1 and 100');
  const ids = tx(() => Array.from({ length: quantity }, () => insert('spools', SPOOL_FIELDS, body)));
  return { id: ids[0], ids };
});
app.get('/api/drying', async () => ({ limits: dryLimits(), spools: spoolsToDry().map((s) => ({ id: s.id, dry_limit: s.dry_limit, dry_days: s.dry_days, dry_due: s.dry_due })) }));
app.post('/api/spools/:id/dried', async (req: any) => (run('UPDATE spools SET dried_at = ? WHERE id = ?', new Date().toISOString(), req.params.id), { ok: true }));
app.post('/api/spools/:id/assign', async (req: any) => {
  const { printer_id = null, ams_id = null, tray_id = null } = req.body ?? {};
  tx(() => {
    if (printer_id != null) run('UPDATE spools SET printer_id = NULL, ams_id = NULL, tray_id = NULL WHERE printer_id = ? AND ams_id = ? AND tray_id = ?', printer_id, ams_id, tray_id);
    run('UPDATE spools SET printer_id = ?, ams_id = ?, tray_id = ? WHERE id = ?', printer_id, printer_id == null ? null : ams_id, printer_id == null ? null : tray_id, req.params.id);
  });
  return { ok: true };
});

// ---------- Model library ----------
const fileRow = (id: any) => get('SELECT * FROM files WHERE id = ?', id) ?? (() => { throw fail(404, 'File not found'); })();
const publicFile = (f: any) => ({ ...f, path: undefined, plates: JSON.parse(f.plates), thumb: !!f.thumb });

app.get('/api/files', async () => all("SELECT f.*, p.name project_name, (SELECT COUNT(*) FROM jobs j WHERE j.file_id = f.id AND j.status = 'done') printed, (SELECT COUNT(*) FROM jobs j WHERE j.file_id = f.id AND j.status IN ('queued', 'starting', 'printing')) waiting FROM files f LEFT JOIN projects p ON p.id = f.project_id ORDER BY f.id DESC").map(publicFile));
/** Stores the files of an upload, and returns them with the other fields of the form. */
async function receive(req: any): Promise<{ files: { stored: string; name: string }[]; fields: Record<string, string> }> {
  const files: { stored: string; name: string }[] = [];
  const fields: Record<string, string> = {};
  try {
    for await (const part of req.parts()) {
      if (part.type !== 'file') { fields[part.fieldname] = String(part.value ?? ''); continue; }
      const name = cleanName(part.filename);
      const stored = storagePath(name);
      files.push({ stored, name });
      await pipeline(part.file, fs.createWriteStream(stored));
      if (part.file.truncated) throw fail(413, `${name} is larger than the upload limit`);
    }
    if (!files.length) throw fail(400, 'No file received');
  } catch (e) {
    for (const f of files) fs.rmSync(f.stored, { force: true });
    throw e;
  }
  return { files, fields };
}
// New files go to the given project, or to the one their name fits. A file with a known name becomes a new version.
app.post('/api/files', async (req: any) => {
  const { files, fields } = await receive(req);
  const projectId = Number(fields.project_id) || null;
  if (projectId && !get('SELECT 1 FROM projects WHERE id = ?', projectId)) {
    for (const f of files) fs.rmSync(f.stored, { force: true });
    throw fail(404, 'Project not found');
  }
  const added: { id: number; version: number; known: boolean; name: string; project_id: number }[] = [];
  for (const f of files) {
    const r = await placeFile(f.stored, f.name, { projectId, note: fields.note?.trim() || null });
    added.push({ ...r, name: f.name, project_id: fileRow(r.id).project_id });
  }
  return { ids: added.map((a) => a.id), added };
});
// A new version of a file, whatever it is called: kept next to the earlier ones, which stay linked to the prints made from them.
app.post('/api/files/:id/version', async (req: any) => {
  const old = fileRow(req.params.id);
  const { files: [file, ...more], fields } = await receive(req);
  for (const f of more) fs.rmSync(f.stored, { force: true });
  const id = await addFile(file.stored, file.name, old.project_id);
  return { id, version: makeVersion(id, old, fields.note?.trim().slice(0, 2000) || null) };
});
// Use this version from now on, for example to go back to an earlier one. Builds under way keep theirs.
app.post('/api/files/:id/current', async (req: any) => (makeCurrent(fileRow(req.params.id)), { ok: true }));
app.put('/api/files/:id', async (req: any) => {
  const f = fileRow(req.params.id);
  const b = req.body ?? {};
  tx(() => {
    update('files', ['name', 'tags', 'project_qty', 'notes', 'version_note'], f.id, b);
    if (b.project_id !== undefined) moveFile({ ...f, name: b.name || f.name }, b.project_id === 'new' ? null : Number(b.project_id) || null);
  });
  return { ok: true, project_id: fileRow(f.id).project_id };
});
app.delete('/api/files/:id', async (req: any) => {
  const f = fileRow(req.params.id);
  const build = buildUsing(f.id);
  if (build) throw fail(400, `Build ${build.number} is being printed from this version. Finish or stop the build first.`);
  deleteFile(f);
  return { ok: true };
});
app.get('/api/files/:id/plates/:plate/thumb', async (req: any, reply) => {
  const image = await plateImage(fileRow(req.params.id), Number(req.params.plate));
  if (!image) throw fail(404, 'No thumbnail');
  return reply.header('Content-Type', 'image/png').header('Cache-Control', 'private, max-age=86400').send(fs.createReadStream(image));
});
app.get('/api/files/:id/thumb', async (req: any, reply) => {
  const f = fileRow(req.params.id);
  if (!f.thumb || !fs.existsSync(f.thumb)) throw fail(404, 'No thumbnail');
  return reply.header('Content-Type', 'image/png').header('Cache-Control', 'private, max-age=86400').send(fs.createReadStream(f.thumb));
});
app.get('/api/files/:id/download', async (req: any, reply) => {
  const f = fileRow(req.params.id);
  if (!fs.existsSync(f.path)) throw fail(404, 'The file is missing from storage');
  return reply
    .header('Content-Type', 'application/octet-stream')
    .header('Content-Length', fs.statSync(f.path).size)
    .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`)
    .send(fs.createReadStream(f.path));
});

// ---------- To-dos ----------
app.get('/api/todos', async () => listTodos());
app.post('/api/todos', async (req: any) => ({ id: saveTodo(null, req.body) }));
app.put('/api/todos/:id', async (req: any) => (saveTodo(req.params.id, req.body), { ok: true }));
app.delete('/api/todos/:id', async (req: any) => (run('DELETE FROM todos WHERE id = ?', req.params.id), { ok: true }));
// Making a new upload key replaces the old one. It is shown once.
app.post('/api/upload-key', async () => {
  const key = 'pd_' + randomBytes(24).toString('hex');
  setSetting('secret_upload_key', sha256(key).toString('hex'));
  return { key };
});
app.delete('/api/upload-key', async () => (setSetting('secret_upload_key', ''), { ok: true }));
app.post('/api/todos/import', async (req: any) => {
  const part = await req.file();
  if (!part) throw fail(400, 'No file received');
  const temp = storagePath('import.zip');
  try {
    await pipeline(part.file, fs.createWriteStream(temp));
    if (part.file.truncated) throw fail(413, 'This file is larger than the upload limit');
    return await importTodos(temp, MAX_UPLOAD);
  } finally {
    fs.rmSync(temp, { force: true });
  }
});

// ---------- Jobs: queue and history ----------
const JOB_SELECT = `SELECT j.*, p.name printer_name, o.number order_number, b.number build_number, b.qty build_qty, COALESCE(b.project_id, f.project_id) project_id, pr.name project_name, (f.thumb IS NOT NULL OR j.thumb IS NOT NULL) has_thumb
  FROM jobs j LEFT JOIN printers p ON p.id = j.printer_id LEFT JOIN orders o ON o.id = j.order_id LEFT JOIN files f ON f.id = j.file_id
  LEFT JOIN builds b ON b.id = j.build_id LEFT JOIN projects pr ON pr.id = COALESCE(b.project_id, f.project_id)`;
const jobRow = (id: any) => get('SELECT * FROM jobs WHERE id = ?', id) ?? (() => { throw fail(404, 'Job not found'); })();
const withFilaments = (j: any) => ({ ...j, ams_snapshot: undefined, plate_info: undefined, thumb: undefined, snapshot: !!j.snapshot, timelapse: !!j.timelapse, energy_start: undefined, filament_choice: JSON.parse(j.filament_choice || '{}'), filaments: all('SELECT * FROM job_filaments WHERE job_id = ?', j.id) });

/** For a queued print: the filaments its plate was sliced for, and the plates of its file. */
const slicedFor = (j: any) => {
  const plates = j.file_id ? platesOf(get('SELECT plates FROM files WHERE id = ?', j.file_id)) : [];
  const plate = plates.find((p) => p.index === j.plate);
  return { needs: plate?.filaments ?? [], plates: plates.map((p) => p.index), sliced_for: plate?.printer || null };
};
app.get('/api/jobs', async (req: any) => {
  const active = req.query.view !== 'history';
  const rows = active
    ? all(`${JOB_SELECT} WHERE j.status IN ('queued', 'starting', 'printing') ORDER BY j.status = 'queued', j.position, j.id`)
    : all(`${JOB_SELECT} WHERE j.status IN ('done', 'failed', 'cancelled') ORDER BY j.finished_at DESC LIMIT ?`, Math.min(Number(req.query.limit) || 300, 2000));
  const rowsById = new Map(rows.map((j) => [j.id, j]));
  return rows.map(withFilaments).map((j) => (j.status === 'queued' ? { ...j, ...slicedFor(j), readiness: readiness(rowsById.get(j.id)) } : j));
});
app.get('/api/jobs/:id/thumb', async (req: any, reply) => {
  const job = jobRow(req.params.id);
  const file = job.file_id ? get('SELECT * FROM files WHERE id = ?', job.file_id) : null;
  const thumb = job.thumb ?? (platesOf(file).length > 1 ? await plateImage(file, job.plate).catch(() => null) : null) ?? file?.thumb;
  if (!thumb || !fs.existsSync(thumb)) throw fail(404, 'No thumbnail');
  return reply.header('Content-Type', 'image/png').header('Cache-Control', 'private, max-age=86400').send(fs.createReadStream(thumb));
});
const media = (kind: 'snapshot' | 'timelapse', type: string) => async (req: any, reply: any) => {
  const file = jobRow(req.params.id)[kind];
  if (!file || !fs.existsSync(file)) throw fail(404, 'Not available');
  return reply.header('Content-Type', type).header('Content-Length', fs.statSync(file).size).header('Cache-Control', 'private, max-age=86400').send(fs.createReadStream(file));
};
app.get('/api/jobs/:id/snapshot.jpg', media('snapshot', 'image/jpeg'));
app.get('/api/jobs/:id/timelapse.mp4', media('timelapse', 'video/mp4'));
app.post('/api/jobs', async (req: any) => {
  const b = req.body ?? {};
  const file = fileRow(b.file_id);
  if (!file.printable) throw fail(400, 'Only sliced .3mf files can be queued. Slice the model and export it as a .gcode.3mf first.');
  const copies = Math.min(Math.max(Number(b.copies) || 1, 1), 50);
  const plates = pickPlates(file, b.plates ?? (b.plate || platesOf(file)[0]?.index));
  // One complete set of plates after the other.
  return { ids: tx(() => Array.from({ length: copies }, () => plates.map((plate) => queueFile(file.id, { ...b, plate }))).flat()) };
});
// Log a print by hand (for prints made while the app was not running).
app.post('/api/jobs/manual', async (req: any) => {
  const b = req.body ?? {};
  if (!b.name) throw fail(400, 'Missing name');
  const finished = b.finished_at ? new Date(b.finished_at) : new Date();
  const duration = Math.max(0, Number(b.duration_min) || 0) * 60;
  const id = insert('jobs', ['name', 'printer_id', 'order_id', 'status', 'source', 'started_at', 'finished_at', 'duration_s', 'progress', 'notes'], {
    ...b, status: ['done', 'failed', 'cancelled'].includes(b.status) ? b.status : 'done', source: 'manual',
    started_at: new Date(finished.getTime() - duration * 1000).toISOString(), finished_at: finished.toISOString(), duration_s: duration, progress: 100,
  });
  if (b.printer_id) run('UPDATE printers SET print_hours = print_hours + ? WHERE id = ?', duration / 3600, b.printer_id);
  setJobFilaments(id, b.filaments ?? [], 'manual');
  return { id };
});
app.put('/api/jobs/:id', async (req: any) => {
  const job = jobRow(req.params.id);
  const b = req.body ?? {};
  const finished = ['done', 'failed', 'cancelled'].includes(job.status);
  if (job.status === 'queued' && b.plate !== undefined && Number(b.plate) !== job.plate) {
    if (job.build_id) throw fail(400, 'This print belongs to a build, so its plate cannot be changed. Add the other plate to the queue from the project instead.');
    const file = fileRow(job.file_id);
    [b.plate] = pickPlates(file, b.plate);
    b.name = printName(file, b.plate, b.name || job.name);
    run('UPDATE jobs SET filament_choice = ? WHERE id = ?', cleanChoices(JSON.parse(job.filament_choice || '{}'), platesOf(file).find((p) => p.index === b.plate)!.filaments), job.id);
  }
  update('jobs', job.status === 'queued' ? ['name', 'printer_id', 'order_id', 'plate', 'position', 'notes'] : ['name', 'order_id', 'notes'], job.id, b);
  if (finished) {
    // Saving a finished print counts as having looked it over; the result can be corrected here too.
    run('UPDATE jobs SET reviewed = 1, status = ? WHERE id = ?', ['done', 'failed', 'cancelled'].includes(b.status) ? b.status : job.status, job.id);
    if (Array.isArray(b.filaments)) setJobFilaments(job.id, b.filaments, 'manual');
  }
  syncBuild(job.build_id, finished && job.status === 'done' && b.status !== undefined && b.status !== 'done');
  syncOrder(job.order_id);
  if (b.order_id !== undefined) syncOrder(b.order_id || null);
  return { ok: true };
});
// Choose which filament a queued print uses. With "all_plates", the other queued plates of the same file (and order) get it too.
const saveChoice = (job: any, choice: any) => run('UPDATE jobs SET filament_choice = ? WHERE id = ?', cleanChoices(choice, slicedFor(job).needs), job.id);
app.put('/api/jobs/:id/filament', async (req: any) => {
  const job = jobRow(req.params.id);
  const b = req.body ?? {};
  if (job.status !== 'queued') throw fail(400, 'The filament can only be changed while the print is in the queue');
  const jobs = b.all_plates ? all("SELECT * FROM jobs WHERE status = 'queued' AND file_id = ? AND order_id IS ?", job.file_id, job.order_id) : [job];
  tx(() => jobs.forEach((j) => {
    // Filaments this plate does not use keep what was chosen for them on the other plates.
    const kept = Object.fromEntries(Object.entries(JSON.parse(j.filament_choice || '{}')).filter(([id]) => !slicedFor(job).needs.some((f) => f.id === Number(id))));
    saveChoice(j, { ...kept, ...(b.choice ?? {}) });
  }));
  return { ok: true, count: jobs.length };
});
app.get('/api/jobs/:id', async (req: any) => {
  const job = withFilaments(get(`${JOB_SELECT} WHERE j.id = ?`, req.params.id) ?? jobRow(req.params.id));
  return job.status === 'queued' ? { ...job, ...slicedFor(job) } : job;
});
app.post('/api/jobs/:id/reviewed', async (req: any) => (run('UPDATE jobs SET reviewed = 1 WHERE id = ?', jobRow(req.params.id).id), { ok: true }));
app.post('/api/jobs/reorder', async (req: any) => {
  tx(() => (req.body?.ids ?? []).forEach((id: number, i: number) => run("UPDATE jobs SET position = ? WHERE id = ? AND status = 'queued'", i + 1, id)));
  return { ok: true };
});
app.delete('/api/jobs/:id', async (req: any) => {
  const job = jobRow(req.params.id);
  if (job.status === 'printing') throw fail(400, 'Stop the print before deleting it');
  setJobFilaments(job.id, [], ''); // returns the filament to the spools
  if (job.printer_id && job.finished_at) run('UPDATE printers SET print_hours = MAX(0, print_hours - ?) WHERE id = ?', job.duration_s / 3600, job.printer_id);
  run('DELETE FROM jobs WHERE id = ?', job.id);
  for (const f of [job.thumb, job.snapshot, job.timelapse]) if (f) fs.rmSync(f, { force: true });
  return { ok: true };
});
app.post('/api/jobs/:id/start', async (req: any) => {
  const job = jobRow(req.params.id);
  const b = req.body ?? {};
  await startJob(job, b.printer_id ?? job.printer_id, Array.isArray(b.ams_mapping) ? b.ams_mapping.map(Number) : [], b.options ?? {});
  return { ok: true };
});
// Start a queued job by itself at a set time.
app.put('/api/jobs/:id/schedule', async (req: any) => {
  const job = jobRow(req.params.id);
  const b = req.body ?? {};
  if (job.status !== 'queued') throw fail(400, 'This job is not in the queue');
  const at = new Date(b.start_at);
  if (isNaN(at.getTime()) || at.getTime() < Date.now() + 30_000) throw fail(400, 'Choose a time in the future');
  const printerId = b.printer_id ?? job.printer_id;
  if (!printerId || !get('SELECT 1 FROM printers WHERE id = ?', printerId)) throw fail(400, 'Choose a printer');
  const wrong = wrongModel(jobPlate(job), printerRow(printerId));
  if (wrong) throw fail(400, `${wrong}.`);
  run('UPDATE printers SET plate_clear = 1 WHERE id = ?', printerId); // confirmed in the dialog
  if (b.filament_choice !== undefined) saveChoice(job, b.filament_choice);
  run('UPDATE jobs SET start_at = ?, scheduled_at = ?, schedule_note = NULL, printer_id = ?, options = ? WHERE id = ?', at.toISOString(), new Date().toISOString(), printerId, JSON.stringify(b.options ?? {}), job.id);
  return { ok: true };
});
app.delete('/api/jobs/:id/schedule', async (req: any) => {
  run("UPDATE jobs SET start_at = NULL, schedule_note = NULL WHERE id = ? AND status = 'queued'", jobRow(req.params.id).id);
  return { ok: true };
});
// Queue a finished print again.
app.post('/api/jobs/:id/reprint', async (req: any) => {
  const job = jobRow(req.params.id);
  const file = job.file_id ? get('SELECT * FROM files WHERE id = ?', job.file_id) : null;
  if (!file?.printable) throw fail(400, 'This print has no sliced file in the Library, so it cannot be queued again. Upload the file to the Library first.');
  const pos = get("SELECT COALESCE(MAX(position), 0) + 1 p FROM jobs WHERE status = 'queued'").p;
  // It counts for the same build, as long as that still misses this plate.
  const build = job.build_id ? get("SELECT * FROM builds WHERE id = ? AND status = 'active'", job.build_id) : null;
  const wanted = build && progress(build)[job.build_item]?.missing > 0;
  return { id: insert('jobs', ['name', 'file_id', 'printer_id', 'order_id', 'plate', 'position', 'filament_choice', 'build_id', 'build_item'], { ...job, position: pos, build_id: wanted ? job.build_id : null, build_item: wanted ? job.build_item : null }) };
});
// Close a record by hand if the app missed the end of a print.
app.post('/api/jobs/:id/finish', async (req: any) => {
  const job = jobRow(req.params.id);
  if (!['starting', 'printing'].includes(job.status)) throw fail(400, 'This job is not running');
  finalizeJob(job, ['done', 'failed', 'cancelled'].includes(req.body?.status) ? req.body.status : 'done', null);
  return { ok: true };
});

// ---------- Orders ----------
const ORDER_SELECT = `SELECT o.*, c.name customer_name,
  (SELECT COALESCE(SUM(qty * unit_price), 0) FROM order_items i WHERE i.order_id = o.id) subtotal,
  (SELECT COALESCE(SUM(total_cost), 0) FROM jobs j WHERE j.order_id = o.id) cost,
  (SELECT COUNT(*) FROM jobs j WHERE j.order_id = o.id) job_count
  FROM orders o LEFT JOIN customers c ON c.id = o.customer_id`;
/** Adds what an order costs besides its prints: bought parts and products from stock. */
const withExtraCost = (o: any) => { const extra_cost = orderExtraCost(o.id); return { ...o, extra_cost, cost: o.cost + extra_cost }; };
const ORDER_FIELDS = ['number', 'title', 'customer_id', 'status', 'due_date', 'vat_rate', 'notes'];
function saveItems(orderId: number, items: any) {
  if (!Array.isArray(items)) return;
  run('DELETE FROM order_items WHERE order_id = ?', orderId);
  for (const i of items) if (i.description) run('INSERT INTO order_items (order_id, description, qty, unit_price, set_id, file_id, plate) VALUES (?, ?, ?, ?, ?, ?, ?)', orderId, i.description, Number(i.qty) || 0, Number(i.unit_price) || 0, Number(i.set_id) || null, (!Number(i.set_id) && Number(i.file_id)) || null, (!Number(i.set_id) && Number(i.file_id) && Number(i.plate)) || null);
}
app.get('/api/orders', async () => all(`${ORDER_SELECT} ORDER BY o.id DESC`).map(withExtraCost));
app.get('/api/orders/:id', async (req: any) => {
  const o = get(`${ORDER_SELECT} WHERE o.id = ?`, req.params.id);
  if (!o) throw fail(404, 'Order not found');
  return { ...withExtraCost(o), from_stock: get('SELECT COALESCE(SUM(qty), 0) n FROM reservations WHERE order_id = ?', o.id).n, items: all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', o.id), jobs: all(`${JOB_SELECT} WHERE j.order_id = ? ORDER BY j.id`, o.id) };
});
app.post('/api/orders', async (req: any) =>
  tx(() => {
    const id = insert('orders', ORDER_FIELDS, { vat_rate: Number(getSetting('vat_rate')), ...req.body });
    if (!req.body?.number) run('UPDATE orders SET number = ? WHERE id = ?', 'O-' + String(id).padStart(4, '0'), id);
    saveItems(id, req.body?.items);
    takeFromStock(id);
    return { id };
  }),
);
app.put('/api/orders/:id', async (req: any) =>
  tx(() => {
    update('orders', ORDER_FIELDS, req.params.id, req.body);
    saveItems(Number(req.params.id), req.body?.items);
    takeFromStock(Number(req.params.id));
    return { ok: true };
  }),
);
// Queue everything an order still needs, in one step.
app.post('/api/orders/:id/queue', async (req: any) => {
  const id = Number(req.params.id);
  if (!get('SELECT 1 FROM orders WHERE id = ?', id)) throw fail(404, 'Order not found');
  return tx(() => {
    const r = queueOrder(id, queueFile);
    run("UPDATE orders SET status = 'accepted' WHERE id = ? AND status = 'quote' AND ? > 0", id, r.added + r.from_stock);
    syncOrder(id);
    return r;
  });
});
// The quote or invoice as a PDF file.
app.get('/api/orders/:id/pdf', async (req: any, reply) => {
  const pdf = await orderPdf(req.params.id);
  if (!pdf) throw fail(404, 'Order not found');
  return reply.header('content-type', 'application/pdf').header('content-disposition', `attachment; filename="${pdf.name}"`).send(pdf.data);
});
app.delete('/api/orders/:id', async (req: any) => (run('DELETE FROM orders WHERE id = ?', req.params.id), { ok: true }));
app.post('/api/quote', async (req: any) => quote(req.body ?? {}));
// A link the customer can open without signing in. It shows the order's status only, no prices.
app.post('/api/orders/:id/share', async (req: any) => {
  const o = get('SELECT id, public_token FROM orders WHERE id = ?', req.params.id);
  if (!o) throw fail(404, 'Order not found');
  const token = o.public_token ?? randomBytes(18).toString('base64url');
  run('UPDATE orders SET public_token = ? WHERE id = ?', token, o.id);
  return { token };
});
app.delete('/api/orders/:id/share', async (req: any) => (run('UPDATE orders SET public_token = NULL WHERE id = ?', req.params.id), { ok: true }));
app.get('/api/public/order/:token', async (req: any) => {
  const token = String(req.params.token);
  const o = token.length >= 20 ? get('SELECT * FROM orders WHERE public_token = ?', token) : null;
  if (!o) throw fail(404, 'This link is not valid any more');
  const jobs = all('SELECT status, progress FROM jobs WHERE order_id = ?', o.id);
  const n = (...s: string[]) => jobs.filter((j) => s.includes(j.status)).length;
  return {
    business: getSetting('business_name') || '', number: o.number, title: o.title, status: o.status, due_date: o.due_date,
    items: all('SELECT description, qty FROM order_items WHERE order_id = ? ORDER BY id', o.id),
    prints: { done: n('done'), printing: n('starting', 'printing'), waiting: n('queued'), progress: jobs.find((j) => j.status === 'printing')?.progress ?? null },
  };
});

// ---------- Maintenance ----------
const DEFAULT_TASKS: [string, number | null, number | null][] = [
  ['Clean build plate', null, 14],
  ['Clean and lubricate rods / linear rails', 300, 90],
  ['Lubricate Z lead screws', 300, 90],
  ['Check belt tension', 500, 180],
  ['Clean nozzle wiper and purge chute', 100, 30],
  ['Inspect hotend, nozzle and PTFE tube', 500, 180],
  ['Clean camera lens and chamber', null, 90],
  ['Replace carbon filter (enclosed printers)', 500, null],
];
function taskStatus(t: any) {
  const hoursLeft = t.interval_hours ? t.interval_hours - (t.print_hours - t.last_done_hours) : null;
  const since = t.last_done_at ? (Date.now() - Date.parse(t.last_done_at)) / 86400_000 : null;
  const daysLeft = t.interval_days ? (since === null ? 0 : t.interval_days - since) : null;
  return { ...t, hours_left: hoursLeft, days_left: daysLeft, due: (hoursLeft !== null && hoursLeft <= 0) || (daysLeft !== null && daysLeft <= 0) };
}
const tasks = () => all('SELECT t.*, p.name printer_name, p.print_hours FROM maintenance_tasks t JOIN printers p ON p.id = t.printer_id ORDER BY p.name, t.name').map(taskStatus);
const TASK_FIELDS = ['printer_id', 'name', 'interval_hours', 'interval_days', 'notes'];
app.get('/api/maintenance', async () => tasks());
app.post('/api/maintenance', async (req: any) => {
  const p = printerRow(req.body?.printer_id);
  const id = insert('maintenance_tasks', TASK_FIELDS, req.body);
  run('UPDATE maintenance_tasks SET last_done_at = ?, last_done_hours = ? WHERE id = ?', new Date().toISOString(), p.print_hours, id);
  return { id };
});
app.put('/api/maintenance/:id', async (req: any) => (update('maintenance_tasks', TASK_FIELDS, req.params.id, req.body), { ok: true }));
app.delete('/api/maintenance/:id', async (req: any) => (run('DELETE FROM maintenance_tasks WHERE id = ?', req.params.id), { ok: true }));
app.post('/api/maintenance/defaults', async (req: any) => {
  const p = printerRow(req.body?.printer_id);
  const nowIso = new Date().toISOString();
  for (const [name, h, d] of DEFAULT_TASKS) {
    if (get('SELECT 1 FROM maintenance_tasks WHERE printer_id = ? AND name = ?', p.id, name)) continue;
    run('INSERT INTO maintenance_tasks (printer_id, name, interval_hours, interval_days, last_done_at, last_done_hours) VALUES (?, ?, ?, ?, ?, ?)', p.id, name, h, d, nowIso, p.print_hours);
  }
  return { ok: true };
});
app.get('/api/maintenance/log', async () =>
  all('SELECT l.*, p.name printer_name, pt.name part_name FROM maintenance_log l LEFT JOIN printers p ON p.id = l.printer_id LEFT JOIN parts pt ON pt.id = l.part_id ORDER BY l.done_at DESC LIMIT 500'),
);
// Log maintenance: either completes a scheduled task (task_id) or records a one-off entry.
app.post('/api/maintenance/log', async (req: any) =>
  tx(() => {
    const b = req.body ?? {};
    const task = b.task_id ? get('SELECT * FROM maintenance_tasks WHERE id = ?', b.task_id) : null;
    const p = printerRow(task?.printer_id ?? b.printer_id);
    const title = task?.name ?? b.title;
    if (!title) throw fail(400, 'Missing title');
    const doneAt = new Date().toISOString();
    const qty = b.part_id ? Number(b.part_qty) || 1 : null;
    const id = run('INSERT INTO maintenance_log (printer_id, task_id, title, done_at, print_hours, cost, part_id, part_qty, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      p.id, task?.id ?? null, title, doneAt, p.print_hours, Number(b.cost) || 0, b.part_id || null, qty, b.notes || null).lastInsertRowid;
    if (task) run('UPDATE maintenance_tasks SET last_done_at = ?, last_done_hours = ? WHERE id = ?', doneAt, p.print_hours, task.id);
    if (b.part_id) run('UPDATE parts SET qty = MAX(0, qty - ?) WHERE id = ?', qty, b.part_id);
    return { id: Number(id) };
  }),
);
app.delete('/api/maintenance/log/:id', async (req: any) => (run('DELETE FROM maintenance_log WHERE id = ?', req.params.id), { ok: true }));

// ---------- Dashboard, statistics, settings ----------
app.get('/api/dashboard', async () => {
  const month = new Date().toISOString().slice(0, 7);
  return {
    month: get(
      `SELECT COUNT(*) prints, COALESCE(SUM(status = 'failed'), 0) failed, COALESCE(SUM(duration_s), 0) / 3600.0 hours,
        COALESCE(SUM(filament_g), 0) filament_g, COALESCE(SUM(total_cost), 0) cost
       FROM jobs WHERE status IN ('done', 'failed', 'cancelled') AND substr(finished_at, 1, 7) = ?`, month),
    low_spools: all('SELECT * FROM spools WHERE archived = 0 AND remaining_g <= low_g ORDER BY remaining_g'),
    low_parts: all('SELECT * FROM parts WHERE qty <= min_qty AND min_qty > 0 ORDER BY name'),
    maintenance_due: tasks().filter((t) => t.due),
    to_dry: spoolsToDry().filter((s) => s.dry_due),
    queued: get("SELECT COUNT(*) n FROM jobs WHERE status = 'queued'").n,
    to_review: get("SELECT COUNT(*) n FROM jobs WHERE reviewed = 0 AND status IN ('done', 'failed', 'cancelled')").n,
    open_orders: get("SELECT COUNT(*) n FROM orders WHERE status IN ('accepted', 'in_progress')").n,
    todos_due: todosDue(),
    todos_open: get('SELECT COUNT(*) n FROM todos WHERE done_at IS NULL').n,
    recent: all(`${JOB_SELECT} WHERE j.status IN ('done', 'failed', 'cancelled') ORDER BY j.finished_at DESC LIMIT 6`),
  };
});
app.get('/api/stats', async () => ({
  months: all(
    `SELECT substr(finished_at, 1, 7) month, COUNT(*) prints, SUM(status = 'done') done, SUM(status != 'done') not_done,
      SUM(duration_s) / 3600.0 hours, SUM(filament_g) filament_g, SUM(filament_cost) filament_cost,
      SUM(energy_cost) energy_cost, SUM(machine_cost) machine_cost, SUM(total_cost) cost
     FROM jobs WHERE status IN ('done', 'failed', 'cancelled') AND finished_at IS NOT NULL
     GROUP BY month ORDER BY month DESC LIMIT 12`),
  printers: all(
    `SELECT p.id, p.name, COUNT(j.id) prints, COALESCE(SUM(j.status = 'failed'), 0) failed, COALESCE(SUM(j.status = 'cancelled'), 0) cancelled, COALESCE(SUM(j.duration_s), 0) / 3600.0 hours, COALESCE(SUM(j.filament_g), 0) filament_g, COALESCE(SUM(j.total_cost), 0) cost
     FROM printers p LEFT JOIN jobs j ON j.printer_id = p.id AND j.status IN ('done', 'failed', 'cancelled') GROUP BY p.id ORDER BY p.name`),
  // Reliability: how often prints fail, and why.
  materials: all(
    `SELECT material, COUNT(*) prints, SUM(status = 'failed') failed FROM (
       SELECT DISTINCT j.id, j.status, s.material FROM jobs j JOIN job_filaments jf ON jf.job_id = j.id JOIN spools s ON s.id = jf.spool_id
       WHERE j.status IN ('done', 'failed', 'cancelled'))
     GROUP BY material ORDER BY prints DESC`),
  files: all(
    `SELECT name, COUNT(*) prints, SUM(status = 'failed') failed FROM jobs WHERE status IN ('done', 'failed', 'cancelled')
     GROUP BY name HAVING failed > 0 ORDER BY failed DESC, prints DESC LIMIT 10`),
  reasons: all("SELECT fail_reason reason, COUNT(*) n, MAX(finished_at) last FROM jobs WHERE status = 'failed' AND fail_reason IS NOT NULL GROUP BY fail_reason ORDER BY n DESC, last DESC LIMIT 10"),
}));
const SETTING_KEYS = ['auto_dispatch', 'labour_rate', 'dry_limits', 'backup_auto', 'backup_keep', 'backup_files', 'ha_mqtt_url', 'ha_mqtt_user',
  'business_name', 'business_address', 'business_payment', 'business_logo', 'app_url', 'inbox_queue', 'auto_spools', 'currency', 'kwh_price', 'vat_rate', 'markup_pct', 'notify_done', 'notify_failed', 'notify_low',
  'notify_ntfy_url', 'notify_discord_url', 'notify_webhook_url', 'notify_email_to', 'smtp_host', 'smtp_port', 'smtp_user', 'smtp_from'];
// The SMTP password is write-only: the app reports whether one is saved, never the value.
const publicSettings = () => ({ inbox_dir: INBOX_DIR, backup_dir: BACKUP_DIR, ha_status: haStatus, ...getSettings(), upload_key_set: getSetting('secret_upload_key') ? 1 : 0, smtp_pass_set: getSetting('secret_smtp_pass') ? 1 : 0, ha_mqtt_pass_set: getSetting('secret_ha_mqtt_pass') ? 1 : 0 });
// Viewers get the settings the pages need, without notification addresses or server details.
app.get('/api/settings', async (req) => {
  const all = publicSettings() as Record<string, any>;
  if (whoIs(req)?.role === 'admin') return all;
  return Object.fromEntries(Object.entries(all).filter(([k]) => !/^(notify_.*_url|notify_email_to|smtp_|ha_mqtt_|inbox_dir|backup_dir)/.test(k)));
});
app.put('/api/settings', async (req: any) => {
  const b = req.body ?? {};
  for (const k of ['app_url', 'notify_ntfy_url', 'notify_discord_url', 'notify_webhook_url']) {
    if (b[k] && !/^https?:\/\//i.test(String(b[k]).trim())) throw fail(400, 'Addresses must start with http:// or https://');
  }
  if (b.ha_mqtt_url && !/^mqtts?:\/\/[^\s]+$/i.test(String(b.ha_mqtt_url).trim())) throw fail(400, 'The MQTT address must look like mqtt://192.168.1.10:1883');
  if (b.business_logo && (!/^data:image\/(png|jpeg|svg\+xml|webp);base64,/.test(b.business_logo) || b.business_logo.length > 400_000)) throw fail(400, 'Use a PNG, JPEG, WebP or SVG logo smaller than 300 kB');
  for (const k of SETTING_KEYS) if (b[k] !== undefined) setSetting(k, String(b[k] ?? '').trim());
  if (b.ha_mqtt_pass) setSetting('secret_ha_mqtt_pass', String(b.ha_mqtt_pass));
  if (b.ha_mqtt_pass_clear) setSetting('secret_ha_mqtt_pass', '');
  haSync();
  if (b.smtp_pass) setSetting('secret_smtp_pass', String(b.smtp_pass));
  if (b.smtp_pass_clear) setSetting('secret_smtp_pass', '');
  return publicSettings();
});
app.post('/api/notify/test', async () => {
  const names = channelNames();
  if (!names.length) throw fail(400, 'Save at least one notification channel first');
  const errors = await notify('test', 'Test notification', 'Notifications from PrintDeck are working.');
  if (errors.length) throw fail(502, errors.join(' · '));
  return { sent: names };
});
app.post('/api/recalculate', async () => {
  for (const j of all("SELECT id FROM jobs WHERE status IN ('done', 'failed', 'cancelled')")) recalcCosts(j.id);
  return { ok: true };
});
app.get('/api/backups', async () => ({ dir: BACKUP_DIR, list: listBackups() }));
app.post('/api/backups', async () => runBackup());
app.get('/api/backup', async (_req, reply) => {
  const tmp = path.join(DATA_DIR, `backup-${Date.now()}.db`);
  db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
  const stream = fs.createReadStream(tmp);
  stream.on('close', () => fs.rm(tmp, () => {}));
  return reply
    .header('Content-Type', 'application/octet-stream')
    .header('Content-Disposition', `attachment; filename="printdeck-${new Date().toISOString().slice(0, 10)}.db"`)
    .send(stream);
});

// ---------- Web UI ----------
if (fs.existsSync(WEB_DIR)) {
  await app.register(fastifyStatic, { root: WEB_DIR });
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html');
    reply.code(404).send({ error: 'Not found' });
  });
}

moveLibraryToProjects();
await readSlicedFor();
run('DELETE FROM sessions WHERE expires < ?', Date.now());
loadErrorTexts();
printers.start();
startExtras();
await app.listen({ port: PORT, host: '0.0.0.0' });
console.log(`PrintDeck is running on port ${PORT}, data in ${DATA_DIR}`);
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => process.exit(0));
