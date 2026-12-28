import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

// The modules open the database on import, so point them at an empty folder first.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'printdeck-unit-'));
process.env.DATA_DIR = dir;
const { colorDistance } = await import('../server/jobs.ts');
const { bestPrinter } = await import('../server/flow.ts');
const { orderTotals, money } = await import('../server/pdf.ts');
const { dryLimits, watch, validPlugHost } = await import('../server/extras.ts');
after(() => { fs.rmSync(dir, { recursive: true, force: true }); setImmediate(() => process.exit(process.exitCode ?? 0)); });

test('colour distance adds up the differences per channel', () => {
  assert.equal(colorDistance('#ffffff', '#ffffff'), 0);
  assert.equal(colorDistance('#000000', '#ffffff'), 765);
  assert.equal(colorDistance('#ff0000', '#fe0102'), 4);
});

test('the best printer has the closest colour, then the fewest hours', () => {
  assert.equal(bestPrinter([]), null);
  assert.equal(bestPrinter([{ id: 1, score: 40, hours: 10 }, { id: 2, score: 0, hours: 900 }])!.id, 2);
  assert.equal(bestPrinter([{ id: 1, score: 0, hours: 500 }, { id: 2, score: 0, hours: 20 }])!.id, 2);
  assert.equal(bestPrinter([{ id: 3, score: 0, hours: 20 }, { id: 2, score: 0, hours: 20 }])!.id, 2);
});

test('order totals round to whole cents', () => {
  assert.deepEqual(orderTotals([{ qty: 3, unit_price: 115.48 }], 25), { subtotal: 346.44, vat: 86.61, total: 433.05 });
  assert.deepEqual(orderTotals([], 25), { subtotal: 0, vat: 0, total: 0 });
  assert.equal(money(1234.5), 'SEK 1,234.50');
});

test('drying limits are read from the setting', () => {
  const limits = dryLimits();
  assert.equal(limits.PLA, 60);
  assert.equal(limits.PETG, 30);
});

test('a smart plug address must be a bare host', () => {
  assert.equal(validPlugHost('192.168.1.60'), true);
  assert.equal(validPlugHost('plug.local:8080'), true);
  assert.equal(validPlugHost('http://192.168.1.60'), false);
  assert.equal(validPlugHost('192.168.1.60/path'), false);
});

test('the picture check stays quiet on a steady print and warns on a sharp change or a frozen picture', () => {
  const fresh = () => ({ frames: 0, lastFrame: null, lastSample: 0, sig: null, base: null, history: [], strikes: 0, stillSince: 0, warned: false }) as any;
  const frame = (seed: number, shift = 0) => Uint8Array.from({ length: 576 }, (_, i) => Math.max(0, Math.min(255, 100 + ((i * 7 + seed * 13) % 9) + shift)));
  let c = fresh();
  let out: string | null = null;
  for (let i = 0; i < 60; i++) out = out ?? watch(c, frame(i), true);
  assert.equal(out, null);
  for (let i = 0; i < 4; i++) out = out ?? watch(c, frame(i, 60 + i * 5), true);
  assert.match(String(out), /changed a lot/);

  c = fresh();
  out = null;
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    for (let i = 0; i < 60; i++) { t += 20_000; out = out ?? watch(c, frame(1), true); }
  } finally {
    Date.now = realNow;
  }
  assert.match(String(out), /has not changed/);
});
