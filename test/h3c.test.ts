import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { canPrint, slicedModel, slotAt, slotIndex } from '../server/models.ts';
import { platesUpload, startApp, startMockPrinter, until, type App } from './helpers.ts';

let app: App;
let p1s: Awaited<ReturnType<typeof startMockPrinter>>;
let h3c: Awaited<ReturnType<typeof startMockPrinter>>;
const ids = { p1s: 0, h3c: 0 };
const state = async (id: number) => (await app.owner.get('/api/printers/state'))[1].find((s: any) => s.id === id);
const job = async (id: number) => (await app.owner.get('/api/jobs'))[1].find((j: any) => j.id === id);
const WHITE = { type: 'PLA', color: '#FFFFFF', used_g: 10 };

/** Uploads a one-plate file sliced for a printer and queues it. Returns the print's id. */
async function queue(name: string, slicer: { code?: string; nozzle?: number }, filaments: any[] = [{ id: 1, ...WHITE }]): Promise<number> {
  await app.owner.call('POST', '/api/files', platesUpload(name, [filaments], undefined, slicer));
  const file = (await app.owner.get('/api/files'))[1].find((f: any) => f.name === name);
  return (await app.owner.post('/api/jobs', { file_id: file.id }))[1].ids[0];
}

before(async () => {
  p1s = await startMockPrinter(4);
  h3c = await startMockPrinter(4, 'H3C', p1s.ports);
  app = await startApp(p1s.env);
  ids.p1s = (await app.owner.post('/api/printers', p1s.printer))[1].id;
  ids.h3c = (await app.owner.post('/api/printers', h3c.printer))[1].id;
  await until('both printers to report their filament', async () => (await state(ids.p1s))?.ams.length && (await state(ids.h3c))?.ams.length);
});
after(async () => { await app?.stop(); await p1s?.stop(); await h3c?.stop(); });

test('slot numbers go both ways for every kind of unit', () => {
  for (const n of [0, 3, 4, 15, 28, 32, 36, 128, 131, 254]) assert.equal(slotIndex(slotAt(n)!), n);
  assert.deepEqual(slotAt(36), { ams_id: 32, tray_id: 8 });
  assert.deepEqual(slotAt(5), { ams_id: 1, tray_id: 1 });
  for (const n of [-1, 20, 37, 255, NaN]) assert.equal(slotAt(n), null);
});

test('the printer a file was sliced for decides where it can print', () => {
  assert.equal(slicedModel('N10'), 'H3C');
  assert.equal(slicedModel('C12'), 'P1S');
  assert.equal(slicedModel(undefined, 'Bambu Lab X1 Carbon'), 'X1C');
  assert.equal(slicedModel(undefined, 'Bambu Lab H3C'), 'H3C');
  assert.equal(slicedModel(), '');
  assert.equal(canPrint('P1S', 'H3C'), false);
  assert.equal(canPrint('H3C', 'P1S'), false);
  assert.equal(canPrint('X1C', 'P1S'), true);
  assert.equal(canPrint('', 'H3C'), true);
});

test('the H3C shows its nine slots, tools and temperatures', async () => {
  const s = await state(ids.h3c);
  assert.equal(s.ams[0].trays.length, 9);
  assert.equal(s.ams[0].trays[5].nozzle, 0.6);
  assert.equal(s.chamber, 31);
  assert.ok(s.nozzle > 0 && s.nozzle < 100);
  assert.equal(s.external, null);
  assert.equal(s.tray_now, 255);
});

test('a print goes to the printer it was sliced for, and nowhere else', async () => {
  const forH3c = await queue('for-h3c.gcode.3mf', { code: 'N10', nozzle: 0.4 });
  const forP1s = await queue('for-p1s.gcode.3mf', { code: 'C12', nozzle: 0.4 });
  const status = async (id: number) => Object.fromEntries((await job(id)).readiness.map((r: any) => [r.printer_id, r.status]));
  assert.deepEqual(await status(forH3c), { [ids.p1s]: 'model', [ids.h3c]: 'ready' });
  assert.deepEqual(await status(forP1s), { [ids.p1s]: 'ready', [ids.h3c]: 'model' });
  assert.equal((await job(forH3c)).sliced_for, 'H3C');

  const [code, body] = await app.owner.post(`/api/jobs/${forP1s}/start`, { printer_id: ids.h3c, ams_mapping: [28] });
  assert.equal(code, 400);
  assert.match(body.error, /sliced for the P1S/);
  assert.equal((await app.owner.put(`/api/jobs/${forP1s}/schedule`, { printer_id: ids.h3c, start_at: new Date(Date.now() + 3600_000).toISOString() }))[0], 400);

  const next = (await app.owner.get('/api/printers/next'))[1];
  assert.equal(next[ids.h3c].id, forH3c);
  assert.equal(next[ids.p1s].id, forP1s);
  for (const id of [forH3c, forP1s]) await app.owner.del(`/api/jobs/${id}`);
});

test('a slot whose tool has another nozzle size is not used', async () => {
  const id = await queue('asa.gcode.3mf', { code: 'N10', nozzle: 0.4 }, [{ id: 1, type: 'ASA', color: '#808080', used_g: 5 }]);
  const r = (await job(id)).readiness.find((x: any) => x.printer_id === ids.h3c);
  assert.equal(r.status, 'filament');
  assert.match(r.issues[0], /slot 6 has a 0.6 mm nozzle/);
  assert.match((await app.owner.post(`/api/jobs/${id}/start`, { printer_id: ids.h3c, ams_mapping: [33] }))[1].error, /0.6 mm/);
  await app.owner.del(`/api/jobs/${id}`);
});

test('a two-colour print runs on the H3C and is taken from the right spools', { timeout: 90_000 }, async () => {
  const spool = async (color_hex: string, tray_id: number) => {
    const { id } = (await app.owner.post('/api/spools', { brand: 'Test', material: 'PLA', color_hex, initial_g: 1000, remaining_g: 500, price: 200 }))[1];
    await app.owner.post(`/api/spools/${id}/assign`, { printer_id: ids.h3c, ams_id: 32, tray_id });
    return id;
  };
  const [white, black] = [await spool('#ffffff', 0), await spool('#000000', 8)];
  const id = await queue('two-colours.gcode.3mf', { code: 'N10', nozzle: 0.4 }, [{ id: 1, type: 'PLA', color: '#000000', used_g: 12 }, { id: 3, ...WHITE }]);
  const ready = (await job(id)).readiness.find((r: any) => r.printer_id === ids.h3c);
  assert.deepEqual(ready.mapping, [36, -1, 28]);
  // The simulated H3C refuses a print whose slots are not written the way the real one wants them.
  assert.equal((await app.owner.post(`/api/jobs/${id}/start`, { printer_id: ids.h3c, ams_mapping: ready.mapping }))[0], 200);
  await until('the slot in use to show', async () => (await state(ids.h3c)).tray_now === 36);
  await until('the print to finish', async () => (await app.owner.get(`/api/jobs/${id}`))[1].status === 'done', 60_000);
  const left = Object.fromEntries((await app.owner.get('/api/spools'))[1].map((s: any) => [s.id, s.remaining_g]));
  assert.equal(left[white], 490);
  assert.equal(left[black], 488);
});

test('files from before this check are read again at the next start', async () => {
  await queue('older.gcode.3mf', { code: 'N10', nozzle: 0.4 });
  const dir = app.dir;
  await app.stop(true);
  const db = new DatabaseSync(path.join(dir, 'printdeck.db'));
  const row = db.prepare("SELECT id, plates FROM files WHERE name = 'older.gcode.3mf'").get() as any;
  const plates = JSON.parse(row.plates).map(({ printer, nozzle, ...p }: any) => p);
  db.prepare('UPDATE files SET plates = ? WHERE id = ?').run(JSON.stringify(plates), row.id);
  db.close();
  app = await startApp(p1s.env, dir);
  const file = (await app.owner.get('/api/files'))[1].find((f: any) => f.name === 'older.gcode.3mf');
  assert.equal(file.plates[0].printer, 'H3C');
  assert.equal(file.plates[0].nozzle, 0.4);
});
