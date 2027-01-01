import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { startApp, startMockPrinter, platesUpload, until, type App, type Client } from './helpers.ts';

const WHITE = { id: 1, type: 'PLA', color: '#FFFFFF', used_g: 20 };
const BLACK = { id: 1, type: 'PLA', color: '#000000', used_g: 5 };

let app: App;
let o: Client;
let mock: Awaited<ReturnType<typeof startMockPrinter>>;
let printer: any;
before(async () => {
  mock = await startMockPrinter(2);
  app = await startApp(mock.env);
  o = app.owner;
  [, printer] = await o.post('/api/printers', mock.printer);
  await until('the printer to come online', async () => (await o.get('/api/printers/state'))[1].find((s: any) => s.id === printer.id)?.ams.length);
});
after(async () => { await app?.stop(); await mock?.stop(); });

const ok = async (r: Promise<[number, any]>) => { const [code, body] = await r; assert.equal(code, 200, JSON.stringify(body)); return body; };
const upload = async (form: FormData, project?: number) => { if (project) form.append('project_id', String(project)); return (await ok(o.call('POST', '/api/files', form))).added; };
const plain = (name: string, text: string) => { const f = new FormData(); f.append('file', new Blob([text]), name); return f; };
const project = async (id: number) => ok(o.get(`/api/projects/${id}`));
const queued = async () => (await o.get('/api/jobs'))[1].filter((j: any) => j.status === 'queued');
const empty = async () => { for (const j of await queued()) await o.del(`/api/jobs/${j.id}`); };
/** Prints a queued job on the simulated printer, or fails it by stopping it. */
async function print(id: number, stop = false) {
  await ok(o.post(`/api/printers/${printer.id}/plate-clear`, {}));
  await ok(o.post(`/api/jobs/${id}/start`, { printer_id: printer.id, ams_mapping: [0] }));
  const state = (...s: string[]) => until(`print ${id}`, async () => { const [, j] = await o.get(`/api/jobs/${id}`); return s.includes(j.status) ? j : null; }, 30_000);
  if (stop) { await state('printing'); await ok(o.post(`/api/jobs/${id}/finish`, { status: 'failed' })); }
  const j = await state('done', 'failed', 'cancelled');
  await until('the printer to be free', async () => !['RUNNING', 'PREPARE'].includes((await o.get('/api/printers/state'))[1].find((s: any) => s.id === printer.id).gcode_state));
  return j.status;
}

test('files with the same name share a project, and a known name becomes a new version', async () => {
  const [stl] = await upload(plain('Lamp.stl', 'solid one'));
  const [sliced] = await upload(platesUpload('Lamp.gcode.3mf', [[WHITE]]));
  assert.equal(sliced.project_id, stl.project_id);
  assert.equal((await upload(platesUpload('Lamp.gcode.3mf', [[WHITE]])))[0].known, true, 'the same file is not stored twice');
  const [v2] = await upload(platesUpload('Lamp.gcode.3mf', [[WHITE], [BLACK]]));
  assert.equal(v2.version, 2);
  // Names a slicer gives by itself link nothing.
  const [a] = await upload(plain('plate_1.stl', 'a'));
  const [b] = await upload(plain('plate_1.stl', 'b'));
  assert.notEqual(a.project_id, b.project_id);

  let p = await project(stl.project_id);
  assert.deepEqual([p.name, p.file_count, p.plates], ['Lamp', 2, 2]);
  const file = p.files.find((f: any) => f.printable);
  assert.deepEqual(file.versions.map((v: any) => [v.version, v.is_current]), [[2, true], [1, false]]);

  // Back to the first version: the complete print follows.
  await ok(o.post(`/api/files/${sliced.id}/current`));
  p = await project(stl.project_id);
  assert.equal(p.plates, 1);
  // Deleting the version in use falls back to the newest that is left.
  await ok(o.del(`/api/files/${sliced.id}`));
  p = await project(stl.project_id);
  assert.equal(p.plates, 2);

  // A file moved out takes its versions along, and a project made for a file goes when it is empty.
  const moved = await ok(o.put(`/api/files/${stl.id}`, { project_id: 'new' }));
  assert.notEqual(moved.project_id, stl.project_id);
  await ok(o.put(`/api/files/${stl.id}`, { project_id: stl.project_id }));
  assert.equal((await o.get(`/api/projects/${moved.project_id}`))[0], 404);
});

test('a project keeps its attributes, and only valid ones', async () => {
  const { id } = await ok(o.post('/api/projects', { name: 'Attributes', category: 'Kitchen', stage: 'ready', tags: 'gift, wall' }));
  assert.equal((await o.put(`/api/projects/${id}`, { link: 'javascript:alert(1)' }))[0], 400);
  assert.equal((await o.put(`/api/projects/${id}`, { stage: 'nope' }))[0], 400);
  await ok(o.put(`/api/projects/${id}`, { link: 'https://makerworld.com/x' }));
  const row = (await o.get('/api/projects'))[1].find((p: any) => p.id === id);
  assert.deepEqual([row.category, row.stage, row.tags, row.link], ['Kitchen', 'ready', 'gift, wall', 'https://makerworld.com/x']);
  assert.equal((await o.get('/api/search?q=kitchen'))[1][0].href, `#/library/project/${id}`);
  // Only real pictures are accepted as photos.
  assert.equal((await o.call('POST', `/api/projects/${id}/photos`, plain('x.png', '<svg onload=alert(1)>')))[0], 400);
});

test('a complete print over two files: build, failure, finish, stock and bought parts', { timeout: 120_000 }, async () => {
  const { id } = await ok(o.post('/api/projects', { name: 'Holder' }));
  await upload(platesUpload('Back.gcode.3mf', [[WHITE]]), id);
  await upload(platesUpload('Hooks.gcode.3mf', [[BLACK]]), id);
  let p = await project(id);
  const [back, hooks] = ['Back.gcode.3mf', 'Hooks.gcode.3mf'].map((n) => p.files.find((f: any) => f.name === n));
  const screw = (await ok(o.post('/api/parts', { name: 'Screw', qty: 10, price: 2 }))).id;
  const set = p.sets[0].id;
  const items = [{ file_root: back.id, plate: 1, qty: 1, pieces: 1 }, { file_root: hooks.id, plate: 1, qty: 2, pieces: 4 }];
  assert.equal((await o.put(`/api/sets/${set}`, { items: [{ ...items[0], plate: 9 }] }))[0], 400);
  await ok(o.put(`/api/sets/${set}`, { name: 'Full kit', items, parts: [{ part_id: screw, qty: 3 }], price: 200 }));
  p = await project(id);
  assert.equal(p.sets[0].prints, 2);
  assert.equal((await ok(o.post('/api/quote', { set_id: set, copies: 2 }))).prints, 3, 'one plate of hooks is enough for two');
  assert.equal((await ok(o.post('/api/quote', { set_id: set, copies: 2 }))).parts, 12);

  const build = await ok(o.post(`/api/sets/${set}/builds`, { qty: 1 }));
  assert.equal(build.added, 2);
  // A new version does not change a build that has begun.
  await upload(platesUpload('Back.gcode.3mf', [[BLACK]]), id);
  const jobs = await queued();
  assert.ok(jobs.every((j: any) => j.build_number === 1));
  assert.equal(jobs.find((j: any) => j.name === 'Back').file_id, back.id);
  assert.equal((await o.del(`/api/files/${back.id}`))[0], 400, 'a version in use by a build cannot be deleted');

  assert.equal(await print(jobs[0].id), 'done');
  assert.equal(await print(jobs[1].id, true), 'failed');
  let [b] = (await project(id)).builds;
  assert.deepEqual([b.status, b.plates_done, b.missing], ['active', 1, 1]);
  assert.deepEqual(await ok(o.post(`/api/builds/${build.id}/queue`)), { added: 1 });
  assert.deepEqual(await ok(o.post(`/api/builds/${build.id}/queue`)), { added: 0 });
  const again = (await queued())[0];
  assert.equal(again.name, 'Hooks');
  assert.equal(await print(again.id), 'done');

  p = await project(id);
  assert.deepEqual([p.builds[0].status, p.sets[0].stock, p.sets[0].real_from], ['done', 1, 1]);
  assert.ok(p.sets[0].real_cost >= 6);
  const screws = async () => (await o.get('/api/parts'))[1].find((x: any) => x.id === screw).qty;
  assert.equal(await screws(), 7);

  // The result is corrected afterwards: the build opens again and the stock goes back.
  await ok(o.put(`/api/jobs/${again.id}`, { status: 'failed' }));
  p = await project(id);
  assert.deepEqual([p.builds[0].status, p.sets[0].stock, await screws()], ['active', 0, 10]);
  await ok(o.put(`/api/jobs/${again.id}`, { status: 'done' }));
  assert.deepEqual([(await project(id)).sets[0].stock, await screws()], [1, 7]);

  // An order takes what is in stock and builds the rest. Delivered, it leaves the stock.
  const items2 = [{ description: 'Holder', qty: 1, unit_price: 200, set_id: set }];
  const order = (await ok(o.post('/api/orders', { title: 'One', status: 'accepted', items: items2 }))).id;
  assert.deepEqual(await ok(o.post(`/api/orders/${order}/queue`)), { added: 0, from_stock: 1 });
  assert.equal((await ok(o.get(`/api/orders/${order}`))).status, 'done');
  const two = (await ok(o.post('/api/orders', { title: 'Two', status: 'accepted', items: items2 }))).id;
  assert.deepEqual(await ok(o.post(`/api/orders/${two}/queue`)), { added: 2, from_stock: 0 }, 'the one in stock is promised to the first order');
  assert.deepEqual(await ok(o.post(`/api/orders/${two}/queue`)), { added: 0, from_stock: 0 });
  await ok(o.put(`/api/orders/${order}`, { status: 'delivered' }));
  assert.equal((await project(id)).sets[0].stock, 0);
  await ok(o.put(`/api/orders/${order}`, { status: 'delivered' }));
  await ok(o.put(`/api/orders/${order}`, { status: 'done' }));
  assert.equal((await project(id)).sets[0].stock, 1);
  assert.equal((await o.del(`/api/projects/${id}`))[0], 400, 'not while a build is under way');

  // Plates that were printed before count, and finish the build when they are all there.
  const open = (await project(id)).builds[0];
  await ok(o.put(`/api/builds/${open.id}`, { item: 0, have: 1 }));
  assert.equal((await queued()).length, 1);
  await ok(o.put(`/api/builds/${open.id}`, { item: 1, have: 1 }));
  assert.equal((await queued()).length, 0);
  assert.equal((await ok(o.get(`/api/orders/${two}`))).status, 'done');
});

test('a stopped build keeps what is complete, and projects can be merged', async () => {
  const [f] = await upload(platesUpload('Clip.gcode.3mf', [[WHITE]]));
  const [g] = await upload(platesUpload('Spring.gcode.3mf', [[BLACK]]));
  const set = (await project(f.project_id)).sets[0].id;
  const build = await ok(o.post(`/api/sets/${set}/builds`, { qty: 3 }));
  await ok(o.put(`/api/builds/${build.id}`, { item: 0, have: 2 }));
  assert.deepEqual(await ok(o.post(`/api/builds/${build.id}/stop`)), { made: 2, removed: 1 });
  assert.equal((await project(f.project_id)).stock, 2);

  await ok(o.post(`/api/projects/${f.project_id}/merge`, { into: g.project_id }));
  assert.equal((await o.get(`/api/projects/${f.project_id}`))[0], 404);
  const p = await project(g.project_id);
  assert.deepEqual([p.file_count, p.builds.length, p.stock], [2, 1, 2]);
  const clip = p.sets.find((s: any) => s.name === 'Clip');
  assert.deepEqual([clip.auto, clip.items.length, p.sets[0].items.length], [false, 1, 2], 'the list that was in use still means the same');
  await empty();
  await ok(o.del(`/api/projects/${g.project_id}`));
  assert.equal((await o.get('/api/files'))[1].some((x: any) => x.id === f.id), false);
});

test('an older library is moved into projects once, after a copy is kept', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'printdeck-old-'));
  let old = await startApp({}, dir);
  await old.stop(true);
  const db = new DatabaseSync(path.join(dir, 'printdeck.db'));
  db.exec(`PRAGMA user_version = 0; DELETE FROM projects;
    INSERT INTO projects (id, name) VALUES (1, 'By hand');`);
  const add = (id: number, name: string, project: number | null, printable = 0, version_of: number | null = null, version = 1, tags = '') =>
    db.prepare("INSERT INTO files (id, name, kind, size, path, project_id, printable, version_of, version, tags) VALUES (?, ?, ?, 1, '/nowhere', ?, ?, ?, ?, ?)").run(id, name, name.split('.').pop()!, project, printable, version_of, version, tags);
  add(1, 'Arm.stl', 1);
  add(2, 'Lamp.stl', null, 0, null, 1, 'gift');
  add(3, 'lamp.gcode.3mf', null, 1, null, 1, 'Gift, wall');
  add(4, 'lamp.gcode.3mf', null, 1);
  add(5, 'lamp v2.gcode.3mf', null, 1, 4, 2);
  add(6, 'Arm.gcode.3mf', null, 1);
  add(7, 'untitled.stl', null);
  add(8, 'untitled.stl', null);
  db.close();

  old = await startApp({}, dir);
  const check = async () => {
    const [, projects] = await old.owner.get('/api/projects');
    assert.deepEqual(projects.map((p: any) => [p.name, p.file_count]), [['By hand', 2], ['Lamp', 2], ['untitled', 1], ['untitled', 1]]);
    assert.equal(projects[1].tags, 'gift, wall');
    const [, lamp] = await old.owner.get(`/api/projects/${projects[1].id}`);
    assert.deepEqual(lamp.files.find((f: any) => f.printable).versions.map((v: any) => [v.id, v.version]), [[5, 3], [4, 2], [3, 1]]);
  };
  try {
  await check();
  assert.ok(fs.existsSync(path.join(dir, 'backups/printdeck-before-projects.db')));
  await old.stop(true);
  old = await startApp({}, dir);
  await check();
  } finally { await old.stop(); }
});
