import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startApp, sampleUpload, type App, type Client } from './helpers.ts';

let app: App;
let o: Client;
before(async () => { app = await startApp(); o = app.owner; });
after(() => app?.stop());

test('nothing is readable without signing in', async () => {
  const anon = app.client();
  assert.equal((await anon.get('/api/spools'))[0], 401);
  assert.equal((await anon.get('/api/settings'))[0], 401);
  assert.equal((await anon.post('/api/auth/login', { password: 'wrong' }))[0], 401);
  const [, status] = await anon.get('/api/auth/status');
  assert.equal(status.authed, false);
});

test('spools: add several, edit, act on many at once, history', async () => {
  const [, made] = await o.post('/api/spools', { brand: 'Acme', material: 'PETG', color_name: 'Blue', color_hex: '#1e63d0', initial_g: 1000, remaining_g: 1000, price: 200, quantity: 3 });
  assert.equal(made.ids.length, 3);
  assert.equal((await o.post('/api/spools', { material: 'PLA', quantity: 101 }))[0], 400);

  await o.put(`/api/spools/${made.ids[0]}`, { remaining_g: 400 });
  let [, spools] = await o.get('/api/spools');
  assert.equal(spools.find((s: any) => s.id === made.ids[0]).remaining_g, 400);
  assert.equal(spools[0].last_used, null);

  assert.deepEqual((await o.post('/api/spools/bulk', { ids: made.ids.slice(0, 2), action: 'location', location: ' Shelf A ' }))[1], { ok: true, count: 2 });
  [, spools] = await o.get('/api/spools');
  assert.deepEqual(spools.filter((s: any) => s.location === 'Shelf A').map((s: any) => s.id).sort(), made.ids.slice(0, 2));

  assert.equal((await o.post('/api/spools/bulk', { ids: made.ids, action: 'explode' }))[0], 400);
  assert.equal((await o.post('/api/spools/bulk', { ids: [], action: 'archive' }))[0], 400);
  assert.equal((await o.post('/api/spools/bulk', { ids: ['1 OR 1=1'], action: 'delete' }))[0], 400);

  await o.post('/api/spools/bulk', { ids: [made.ids[2]], action: 'archive' });
  await o.post('/api/spools/bulk', { ids: [made.ids[1]], action: 'delete' });
  [, spools] = await o.get('/api/spools');
  assert.equal(spools.length, 2);
  assert.equal(spools.find((s: any) => s.id === made.ids[2]).archived, 1);

  const [, history] = await o.get(`/api/spools/${made.ids[0]}/history`);
  assert.equal(history.prints, 0);
  assert.equal(history.unaccounted, 600);
  assert.equal((await o.get('/api/spools/99999/history'))[0], 404);
});

test('drying: a spool bought long ago is due until it is marked as dried', async () => {
  const [, made] = await o.post('/api/spools', { material: 'PLA', color_name: 'Old', purchased_at: '2020-01-01' });
  let [, drying] = await o.get('/api/drying');
  assert.equal(drying.spools.find((s: any) => s.id === made.id).dry_due, true);
  await o.post(`/api/spools/${made.id}/dried`);
  [, drying] = await o.get('/api/drying');
  assert.equal(drying.spools.find((s: any) => s.id === made.id).dry_due, false);
});

test('a viewer can read but not change, and sees no private settings', async () => {
  await o.put('/api/settings', { notify_webhook_url: 'https://example.com/hook' });
  assert.equal((await o.post('/api/users', { username: 'guest', password: 'guest-pass-1', role: 'viewer' }))[0], 200);
  const v = app.client();
  assert.equal((await v.post('/api/auth/login', { username: 'guest', password: 'nope' }))[0], 401);
  assert.equal((await v.post('/api/auth/login', { username: 'guest', password: 'guest-pass-1' }))[0], 200);
  assert.equal((await v.get('/api/spools'))[0], 200);
  assert.equal((await v.post('/api/spools', { material: 'PLA' }))[0], 403);
  assert.equal((await v.post('/api/spools/bulk', { ids: [1], action: 'delete' }))[0], 403);
  assert.equal((await v.get('/api/users'))[0], 403);
  assert.equal((await v.get('/api/backups'))[0], 403);
  const [, settings] = await v.get('/api/settings');
  assert.equal(settings.currency, 'SEK');
  assert.equal('notify_webhook_url' in settings, false);
  assert.equal('notify_webhook_url' in (await o.get('/api/settings'))[1], true);
});

test('library, price calculator, quote, PDF and the customer link', async () => {
  const [up, uploaded] = await o.call('POST', '/api/files', sampleUpload());
  assert.equal(up, 200, JSON.stringify(uploaded));
  const [, files] = await o.get('/api/files');
  const file = files.find((f: any) => f.printable);
  assert.ok(file, 'the sample file is recognised as sliced');

  await o.put('/api/settings', { labour_rate: '400', markup_pct: '50', business_name: 'Test Prints AB', business_payment: 'Bankgiro 123-4567' });
  const [, q] = await o.post('/api/quote', { file_id: file.id, copies: 3, labour_min: 30 });
  assert.equal(q.copies, 3);
  assert.equal(q.labour, 200);
  assert.ok(Math.abs(q.price - q.cost * 1.5) < 0.01);
  assert.ok(Math.abs(q.unit_price * 3 - q.price) < 0.01);
  assert.equal((await o.post('/api/quote', { file_id: 99999 }))[0], 400);

  const [, order] = await o.post('/api/orders', { title: 'Three parts', status: 'quote', items: [{ description: 'Part åäö', qty: 3, unit_price: 115.48, file_id: file.id }] });
  const pdf = await o.raw('GET', `/api/orders/${order.id}/pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.match(pdf.headers.get('content-disposition') ?? '', /Quote-O-0001\.pdf/);
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  assert.ok(bytes.length > 1000);
  assert.equal((await o.get('/api/orders/99999/pdf'))[0], 404);

  const [, share] = await o.post(`/api/orders/${order.id}/share`);
  const anon = app.client();
  const [code, shown] = await anon.get(`/api/public/order/${share.token}`);
  assert.equal(code, 200);
  assert.equal(shown.title, 'Three parts');
  assert.equal(JSON.stringify(shown).includes('115.48'), false, 'no prices on the customer page');
  assert.equal((await anon.get('/api/public/order/not-a-real-token-000000'))[0], 404);
  assert.equal((await anon.get(`/api/orders/${order.id}/pdf`))[0], 401);
  await o.del(`/api/orders/${order.id}/share`);
  assert.equal((await anon.get(`/api/public/order/${share.token}`))[0], 404);
});

test('file versions and a project parts list', async () => {
  const [, files] = await o.get('/api/files');
  const first = files.find((f: any) => f.printable);
  const [, project] = await o.post('/api/projects', { name: 'Robot arm' });
  await o.put(`/api/files/${first.id}`, { project_id: project.id, project_qty: 2 });
  const [, v2] = await o.call('POST', `/api/files/${first.id}/version`, sampleUpload('sample-v2.gcode.3mf'));
  assert.equal(v2.version, 2);
  const [, parts] = await o.get(`/api/projects/${project.id}`);
  assert.equal(parts.parts.length, 1, 'only the newest version is a part');
  assert.equal(parts.parts[0].project_qty, 2);
  assert.deepEqual((await o.post(`/api/projects/${project.id}/queue`))[1], { added: 2 });
  assert.deepEqual((await o.post(`/api/projects/${project.id}/queue`))[1], { added: 0 });
});

test('a backup can be made and is listed', async () => {
  const [, made] = await o.post('/api/backups');
  assert.match(made.name, /^printdeck-\d{4}-\d{2}-\d{2}\.db$/);
  const [, list] = await o.get('/api/backups');
  assert.equal(list.list.length, 1);
  assert.ok(list.list[0].size > 0);
});
