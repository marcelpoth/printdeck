import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startApp, startMockPrinter, platesUpload, until, type App, type Client } from './helpers.ts';

// The simulated printer holds white PLA in A1, black PLA in A2 and orange PETG in A3.
const WHITE = { id: 1, type: 'PLA', color: '#FFFFFF', used_g: 20 };
const BLACK = { id: 2, type: 'PLA', color: '#000000', used_g: 5 };

let app: App;
let o: Client;
let mock: Awaited<ReturnType<typeof startMockPrinter>>;
let printer: any;
let file: any;
before(async () => {
  mock = await startMockPrinter(3);
  app = await startApp(mock.env);
  o = app.owner;
  [, printer] = await o.post('/api/printers', mock.printer);
  await until('the printer to come online', async () => (await o.get('/api/printers/state'))[1].find((s: any) => s.id === printer.id)?.ams.length);
  await o.call('POST', '/api/files', platesUpload('Lamp.gcode.3mf', [[WHITE], [WHITE, BLACK], [BLACK]]));
  file = (await o.get('/api/files'))[1][0];
});
after(async () => { await app?.stop(); await mock?.stop(); });

const queued = async () => (await o.get('/api/jobs'))[1].filter((j: any) => j.status === 'queued');
const job = async (id: number) => (await queued()).find((j: any) => j.id === id);
const empty = async () => { for (const j of await queued()) await o.del(`/api/jobs/${j.id}`); };

test('several plates are queued at once, one complete set after the other', async () => {
  const [, r] = await o.post('/api/jobs', { file_id: file.id, plates: [3, 1], copies: 2 });
  assert.equal(r.ids.length, 4);
  assert.deepEqual((await queued()).map((j: any) => [j.name, j.plate]), [['Lamp (plate 1)', 1], ['Lamp (plate 3)', 3], ['Lamp (plate 1)', 1], ['Lamp (plate 3)', 3]]);
  assert.equal((await o.post('/api/jobs', { file_id: file.id, plates: [1, 9] }))[0], 400);
  assert.equal((await o.post('/api/jobs', { file_id: file.id, plates: [] }))[0], 400);
  assert.equal((await queued()).length, 4, 'nothing is queued when a plate is wrong');

  // Changing the plate in the queue changes the name with it.
  await o.put(`/api/jobs/${r.ids[0]}`, { name: 'Lamp (plate 1)', plate: '2' });
  assert.deepEqual([(await job(r.ids[0])).name, (await job(r.ids[0])).plate], ['Lamp (plate 2)', 2]);
  assert.equal((await o.put(`/api/jobs/${r.ids[0]}`, { plate: 7 }))[0], 400);
  await empty();
});

test('each plate has its own picture', async () => {
  const picture = async (url: string) => (await o.raw('GET', url)).text();
  assert.equal(await picture(`/api/files/${file.id}/plates/2/thumb`), 'picture 2');
  assert.equal(await picture(`/api/files/${file.id}/plates/3/thumb`), 'picture 3');
  assert.equal((await o.get(`/api/files/${file.id}/plates/9/thumb`))[0], 404);
  const [, r] = await o.post('/api/jobs', { file_id: file.id, plates: [3] });
  assert.equal(await picture(`/api/jobs/${r.ids[0]}/thumb`), 'picture 3');
  await empty();
});

test('the filament of a queued print can be chosen, and decides which slot is used', async () => {
  const spool = async (body: any) => (await o.post('/api/spools', { brand: 'Acme', initial_g: 1000, remaining_g: 1000, ...body }))[1].id;
  const blue = await spool({ material: 'PLA', color_name: 'Blue', color_hex: '#1e63d0', location: 'Shelf B' });
  const [, r] = await o.post('/api/jobs', { file_id: file.id, plates: [1, 2, 3], filament_choice: { 1: { spool_id: blue } } });
  const [one, two, three] = r.ids;
  const ready = async (id: number) => (await job(id)).readiness[0];
  assert.equal((await job(one)).filament_choice[1].spool_id, blue);
  assert.deepEqual((await job(three)).filament_choice, {}, 'plate 3 does not use filament 1');

  // Not loaded: the queue says which spool to fetch, though the white PLA the file asks for is loaded.
  assert.equal((await ready(one)).status, 'filament');
  assert.match((await ready(one)).fetch[0], /Load Acme PLA Blue \(1000 g left, stored in Shelf B\)/);

  // Linked to the slot that holds black PLA: that slot is used, whatever its colour.
  await o.post(`/api/spools/${blue}/assign`, { printer_id: printer.id, ams_id: 0, tray_id: 1 });
  assert.equal((await ready(one)).status, 'ready');
  assert.deepEqual((await ready(one)).mapping, [1]);

  // Both filaments of plate 2 from one spool: it has to hold enough for the two together.
  await o.put(`/api/jobs/${two}/filament`, { choice: { 1: { spool_id: blue }, 2: { spool_id: blue } } });
  assert.deepEqual((await ready(two)).mapping, [1, 1]);
  await o.put(`/api/spools/${blue}`, { remaining_g: 22 });
  assert.equal((await ready(one)).status, 'ready');
  assert.match((await ready(two)).issues[0], /Only 22 g left .* needs 25 g/);

  // A slot without a linked spool, for all queued plates at once.
  const slot = { printer_id: printer.id, slot: 0, type: 'PLA', color: '#FFFFFF' };
  assert.equal((await o.put(`/api/jobs/${three}/filament`, { choice: { 2: slot }, all_plates: true }))[1].count, 3);
  assert.deepEqual((await ready(three)).mapping, [-1, 0]);
  assert.deepEqual((await ready(two)).mapping, [1, 0]);
  assert.equal((await job(two)).filament_choice[1].spool_id, blue, 'filament 1 keeps its choice');
  // Something else was put in that slot since.
  await o.put(`/api/jobs/${three}/filament`, { choice: { 2: { ...slot, type: 'PETG' } } });
  assert.match((await ready(three)).issues[0], /no longer in its slot/);

  // A slot whose reading does not fit the chosen spool is not trusted.
  await o.post(`/api/spools/${blue}/assign`, { printer_id: printer.id, ams_id: 0, tray_id: 2 });
  assert.match((await ready(one)).issues[0], /AMS A3 holds PETG, not the chosen Acme PLA Blue/);

  // A deleted spool never turns into another one that gets its number.
  await o.del(`/api/spools/${blue}`);
  assert.match((await ready(one)).issues[0], /no longer in stock/);
  await o.put(`/api/jobs/${one}/filament`, { choice: {} });
  assert.deepEqual((await ready(one)).mapping, [0], 'back to the closest match');
  await empty();
});

test('orders, projects and prices count every plate', async () => {
  const [, all] = await o.post('/api/quote', { file_id: file.id });
  assert.equal(all.grams, 50);
  assert.equal(all.hours, 3);
  assert.equal((await o.post('/api/quote', { file_id: file.id, plate: 3 }))[1].grams, 5);

  const [, order] = await o.post('/api/orders', { title: 'Lamps', status: 'accepted', items: [{ description: 'Lamp', qty: 2, unit_price: 100, file_id: file.id }] });
  await o.post('/api/jobs', { file_id: file.id, plates: [2], order_id: order.id });
  assert.deepEqual((await o.post(`/api/orders/${order.id}/queue`))[1], { added: 5 });
  assert.deepEqual((await o.post(`/api/orders/${order.id}/queue`))[1], { added: 0 });
  await empty();
  const [, part] = await o.post('/api/orders', { title: 'Shade', status: 'accepted', items: [{ description: 'Shade', qty: 2, unit_price: 50, file_id: file.id, plate: 3 }] });
  await o.post(`/api/orders/${part.id}/queue`);
  assert.deepEqual((await queued()).map((j: any) => j.plate), [3, 3]);
  await empty();

  const [, project] = await o.post('/api/projects', { name: 'Lamps' });
  await o.put(`/api/files/${file.id}`, { project_id: project.id, project_qty: 1 });
  await o.post('/api/jobs', { file_id: file.id, plates: [1] });
  let [, p] = await o.get(`/api/projects/${project.id}`);
  assert.deepEqual([p.parts[0].waiting, p.parts[0].grams, p.parts[0].plate_count], [0, 50, 3]);
  assert.deepEqual((await o.post(`/api/projects/${project.id}/queue`))[1], { added: 2 });
  [, p] = await o.get(`/api/projects/${project.id}`);
  assert.equal(p.parts[0].waiting, 1);
  await empty();
});

test('plates print one after the other with the chosen filament', { timeout: 90_000 }, async () => {
  const black = (await o.post('/api/spools', { material: 'PLA', color_name: 'Black', color_hex: '#000000', initial_g: 1000, remaining_g: 1000 }))[1].id;
  await o.post(`/api/spools/${black}/assign`, { printer_id: printer.id, ams_id: 0, tray_id: 1 });
  const [, r] = await o.post('/api/jobs', { file_id: file.id, plates: [1, 3], filament_choice: { 1: { spool_id: black } } });
  for (const [i, id] of r.ids.entries()) {
    const [, started] = await o.post(`/api/printers/${printer.id}/plate-clear`, { start_next: true });
    assert.equal(started.started, `Lamp (plate ${i ? 3 : 1})`);
    const done = await until('the plate to finish', async () => { const [, j] = await o.get(`/api/jobs/${id}`); return j.status === 'done' ? j : null; }, 30_000);
    assert.equal(done.filaments[0].spool_id, black);
  }
  assert.equal((await o.get('/api/spools'))[1].find((s: any) => s.id === black).remaining_g, 975);
});
