import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startApp, startMockPrinter, sampleUpload, until, type App } from './helpers.ts';

let app: App;
let mock: Awaited<ReturnType<typeof startMockPrinter>>;
before(async () => {
  mock = await startMockPrinter(4);
  app = await startApp(mock.env);
});
after(async () => { await app?.stop(); await mock?.stop(); });

test('a print goes from the queue to the history on the simulated printer', { timeout: 90_000 }, async () => {
  const o = app.owner;
  const [, printer] = await o.post('/api/printers', mock.printer);
  await until('the printer to come online', async () => (await o.get('/api/printers/state'))[1].find((s: any) => s.id === printer.id)?.online);

  await o.call('POST', '/api/files', sampleUpload());
  const file = (await o.get('/api/files'))[1].find((f: any) => f.printable);
  const [, queued] = await o.post('/api/jobs', { file_id: file.id });
  const jobId = queued.ids?.[0] ?? queued.id;

  // The queue says whether the loaded filament fits, and which slots to use.
  const ready = await until('the job to be ready', async () => {
    const job = (await o.get('/api/jobs'))[1].find((j: any) => j.id === jobId);
    return job?.readiness?.find((r: any) => r.printer_id === printer.id && r.status === 'ready');
  });
  assert.equal(typeof ready.score, 'number');

  const [code, body] = await o.post(`/api/jobs/${jobId}/start`, { printer_id: printer.id, ams_mapping: ready.mapping });
  assert.equal(code, 200, JSON.stringify(body));
  assert.equal((await o.post(`/api/jobs/${jobId}/start`, { printer_id: printer.id }))[0], 400, 'a job cannot be started twice');

  const done = await until('the print to finish', async () => {
    const job = (await o.get(`/api/jobs/${jobId}`))[1];
    return job.status === 'done' ? job : null;
  }, 60_000);
  assert.equal(done.printer_id, printer.id);
  assert.ok(done.duration_s > 0);

  // A finished print leaves the plate to be cleared before anything starts by itself.
  const row = (await o.get('/api/printers'))[1].find((p: any) => p.id === printer.id);
  assert.equal(row.plate_clear, 0);
  assert.equal('access_code' in row && row.access_code != null, false, 'the access code is never sent back');

  // With "start by itself" on, the next job starts once the plate is marked clear, and not before.
  await o.put('/api/settings', { auto_dispatch: '1' });
  const next = (await o.post('/api/jobs', { file_id: file.id }))[1];
  const nextId = next.ids?.[0] ?? next.id;
  await o.post(`/api/printers/${printer.id}/plate-clear`, {});
  const started = await until('the next print to start by itself', async () => {
    const job = (await o.get(`/api/jobs/${nextId}`))[1];
    return job.status !== 'queued' ? job : null;
  }, 45_000);
  assert.equal(started.printer_id, printer.id);
});
