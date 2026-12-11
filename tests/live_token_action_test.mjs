// Unit + live reachability tests for Muse Next.js Server Action `fetchSubscriptionAction`
// Timezone-robust: must pass identically under TZ=UTC and TZ=Asia/Jakarta.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  extractActionIdFromScript as readerExtract,
  parseMuseRscSubscription as readerParseRsc,
  parseUsageText as readerParseText,
  FALLBACK_SUBSCRIPTION_ACTION_ID,
} from '../reader/muse-usage-reader.mjs';

// Load src/worker.js pure helpers (strip bundler-only imports)
const workerSrc = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace(/export default \{[\s\S]*$/, '');
const workerMod = await import('data:text/javascript;base64,' + Buffer.from(workerSrc).toString('base64'));
const {
  extractActionIdFromScript: workerExtract,
  discoverMuseActionId: workerDiscover,
  parseMuseRscSubscription: workerParseRsc,
  parseMuseUsagePayload: workerParsePayload,
} = workerMod;

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log('  PASS', name);
  passed++;
}

// 1. Action ID extraction
await test('ekstrak Action ID 40-char hex dari bundle JS (forward order)', () => {
  const js = 'const x = createServerReference("406cd44441421b58cea8309747129141947de9f499", callServer, void 0, findSourceMapURL, "fetchSubscriptionAction");';
  assert.equal(readerExtract(js), '406cd44441421b58cea8309747129141947de9f499');
  assert.equal(workerExtract(js), '406cd44441421b58cea8309747129141947de9f499');
});

await test('ekstrak Action ID 42-char hex dari bundle JS (reverse order)', () => {
  const js = 'exports.actions = { name: "fetchSubscriptionAction", id: \'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678ab\' };';
  assert.equal(readerExtract(js), 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678ab');
  assert.equal(workerExtract(js), 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678ab');
});

await test('bundle tanpa fetchSubscriptionAction mengembalikan null', () => {
  assert.equal(readerExtract('console.log("hello");'), null);
  assert.equal(workerExtract('console.log("hello");'), null);
});

// 2. Bounded bundle scanning + early exit (Workers Free 50-subrequest budget safety)
await test('discoverMuseActionId membatasi scan <= 12 bundle & early exit begitu ketemu', async () => {
  const scriptTags = Array.from({ length: 40 }, (_, i) =>
    `<script src="/_next/static/chunks/${i === 25 ? 'app/usage' : 'vendor-' + i}.js"></script>`
  ).join('');
  let fetches = 0;
  const mockFetch = async (u) => {
    fetches++;
    if (u === 'https://muse.ai/') return { ok: true, text: async () => scriptTags };
    if (u.includes('app/usage.js')) {
      return { ok: true, text: async () => 'createServerReference("1111111111222222222233333333334444444444",0,"fetchSubscriptionAction")' };
    }
    return { ok: true, text: async () => 'console.log(1);' };
  };
  const res = await workerDiscover({ Cookie: 'x=1' }, mockFetch);
  assert.equal(res.actionId, '1111111111222222222233333333334444444444');
  assert.equal(res.scanned, 1); // prioritized /chunks/app/ first -> immediate early exit!
  assert.equal(fetches, 2); // 1 HTML + 1 JS chunk

  // Even on complete miss across 40 scripts, cap strictly at 12 bundles (13 total fetches)
  let missFetches = 0;
  const missFetch = async (u) => {
    missFetches++;
    return { ok: true, text: async () => (u === 'https://muse.ai/' ? scriptTags : 'void 0;') };
  };
  const miss = await workerDiscover({ Cookie: 'x=1' }, missFetch);
  assert.equal(miss.source, 'fallback');
  assert.equal(miss.scanned, 12);
  assert.equal(missFetches, 13);
});

// 3. RSC primary fields: usage.resetsAt authoritative over subtitle, 1-decimal floor (99.7% != 100%)
const RSC_PRIMARY = [
  '0:["$@1",["build123",null]]',
  '1:' + JSON.stringify({
    subscription: {
      usageRowLabel: 'Pro Weekly',
      usageRowValueLabel: '64%',
      statusSubtitle: 'Weekly limit resets on Dec 18, 2026',
      tier: { name: 'Pro' },
      usage: { percentUsed: 63.7, resetsAt: 1797552000 }, // 2026-12-18T00:00:00.000Z
      topupRowLabel: 'Additional tokens',
      topupRowValueLabel: '25% used (7500)',
      topupTotal: 10000,
      topupBalance: 7500,
    },
  }),
].join('\n');

await test('parse RSC subscription: resetsAt otoritatif & 1-desimal di reader & worker', () => {
  const expectedIso = new Date(1797552000 * 1000).toISOString();
  for (const fn of [readerParseRsc, workerParseRsc, (s) => workerParsePayload(s, 'text/x-component')]) {
    const p = fn(RSC_PRIMARY);
    assert.equal(p.weekly_pct, 63.7);
    assert.equal(p.plan, 'Pro Weekly');
    assert.equal(p.reset_label, 'Dec 18, 2026');
    assert.equal(p.reset_at, expectedIso);
    assert.equal(p.extra_tokens, 7500);
    assert.equal(p.extra_pct, 25);
    assert.equal(p.additional_permanent, true);
  }
});

// 4. Timezone-robust subtitle fallback (must be 2026-12-18T00:00:00.000Z even in TZ=Asia/Jakarta!)
await test('subtitle tanpa resetsAt di-parse sebagai UTC (tidak bergeser -1 hari di WIB)', () => {
  const rsc = '1:' + JSON.stringify({
    subscription: {
      statusSubtitle: 'Weekly limit resets on Dec 18, 2026',
      usage: { percentUsed: 99.7 },
    },
  });
  for (const fn of [readerParseRsc, workerParseRsc]) {
    const p = fn(rsc);
    assert.equal(p.reset_at, '2026-12-18T00:00:00.000Z');
    assert.equal(p.weekly_pct, 99.7); // 99.7% tidak dibulatkan jadi 100%
  }
});

await test('pembulatan 99.96% -> 99.9% (tidak mengecualikan akun dari readiness), 100% -> 100%', () => {
  const p99 = workerParseRsc('1:' + JSON.stringify({ subscription: { usage: { percentUsed: 99.96 } } }));
  assert.equal(p99.weekly_pct, 99.9);
  const p100 = workerParseRsc('1:' + JSON.stringify({ subscription: { usage: { percentUsed: 100 } } }));
  assert.equal(p100.weekly_pct, 100);
});

// 5. RSC fallback fields (usageRowValueLabel, resetsAt epoch, tier.name, computed topup %)
const RSC_FALLBACK = '1:' + JSON.stringify({
  data: {
    subscription: {
      usageRowValueLabel: '82%',
      tier: { name: 'Max' },
      usage: { resetsAt: 1797638400 },
      topupTotal: 2000,
      topupBalance: 500,
    },
  },
});

await test('parse RSC subscription (semua fallback: usageRowValueLabel, resetsAt epoch, tier.name, hitung topup %)', () => {
  for (const fn of [readerParseRsc, workerParseRsc]) {
    const p = fn(RSC_FALLBACK);
    assert.equal(p.weekly_pct, 82);
    assert.equal(p.plan, 'Max');
    assert.equal(p.reset_at, new Date(1797638400 * 1000).toISOString());
    assert.equal(p.extra_tokens, 500);
    assert.equal(p.extra_pct, 75);
    assert.equal(p.additional_permanent, true);
  }
});

// 6. Empty / HTML catch-all returns {} (no fake numbers!)
await test('HTML catch-all atau RSC tanpa subscription mengembalikan {} (tanpa angka palsu)', () => {
  assert.deepEqual(workerParsePayload('<!DOCTYPE html><html><title>Muse</title></html>', 'text/html'), {});
  assert.deepEqual(readerParseRsc('0:{"error":"Forbidden"}'), {});
});

// 7. DOM text fallback in reader: reads Weekly, never misreads Additional tokens "% used"
await test('DOM fallback membaca baris Weekly dan TIDAK salah baca baris Additional tokens', () => {
  const domOnlyTopup = 'Additional tokens\n25% used (7,500 remaining)';
  const pTop = readerParseText(domOnlyTopup);
  assert.equal(pTop.weekly_pct, undefined);

  const domBoth = 'Pro plan\nAdditional tokens: 25% used\nWeekly limit: 48% used\nResets on 2026-12-18T00:00:00Z\nAdditional tokens: 1,250';
  const p = readerParseText(domBoth);
  assert.equal(p.plan, 'Pro');
  assert.equal(p.weekly_pct, 48);
  assert.equal(p.extra_tokens, 1250);
  assert.equal(p.reset_at, '2026-12-18T00:00:00.000Z');
});

// 8. Live unauthenticated probe to https://muse.ai/ Server Action (no cookie!)
await test('live unauthenticated POST https://muse.ai/ Server Action -> HTTP 401/403 (auth_required)', async () => {
  const pr = await fetch('https://muse.ai/', {
    method: 'POST',
    headers: {
      Accept: 'text/x-component',
      'Content-Type': 'text/plain;charset=UTF-8',
      'Next-Action': FALLBACK_SUBSCRIPTION_ACTION_ID,
      'User-Agent': 'Mozilla/5.0',
    },
    body: JSON.stringify([{ includeAgreement: false }]),
    redirect: 'manual',
  });
  assert.ok(pr.status === 401 || pr.status === 403, 'expected 401/403 without cookie, got ' + pr.status);
});

console.log(`\n==== LIVE TOKEN SERVER ACTION TEST (TZ=${process.env.TZ || 'system'}): ${passed} PASS, 0 FAIL ====`);
