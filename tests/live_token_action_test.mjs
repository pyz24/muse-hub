// Unit + live reachability tests for Muse Next.js Server Action `fetchSubscriptionAction`
// Tests action ID extraction, RSC `text/x-component` subscription parsing (primary + all fallbacks),
// DOM text fallback, and unauthenticated `POST https://muse.ai/` auth_required behavior.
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
  parseMuseRscSubscription: workerParseRsc,
  parseMuseUsagePayload: workerParsePayload,
} = workerMod;

let passed = 0;
function test(name, fn) {
  fn();
  console.log('  PASS', name);
  passed++;
}

// 1. Action ID extraction
test('ekstrak Action ID 40-char hex dari bundle JS (forward order)', () => {
  const js = 'const x = createServerReference("406cd44441421b58cea8309747129141947de9f499", callServer, void 0, findSourceMapURL, "fetchSubscriptionAction");';
  assert.equal(readerExtract(js), '406cd44441421b58cea8309747129141947de9f499');
  assert.equal(workerExtract(js), '406cd44441421b58cea8309747129141947de9f499');
});

test('ekstrak Action ID 42-char hex dari bundle JS (reverse order)', () => {
  const js = 'exports.actions = { name: "fetchSubscriptionAction", id: \'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678ab\' };';
  assert.equal(readerExtract(js), 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678ab');
  assert.equal(workerExtract(js), 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678ab');
});

test('bundle tanpa fetchSubscriptionAction mengembalikan null', () => {
  assert.equal(readerExtract('console.log("hello");'), null);
  assert.equal(workerExtract('console.log("hello");'), null);
});

// 2. RSC primary fields
const RSC_PRIMARY = [
  '0:["$@1",["build123",null]]',
  '1:' + JSON.stringify({
    subscription: {
      usageRowLabel: 'Pro Weekly',
      usageRowValueLabel: '64%',
      statusSubtitle: 'Weekly limit resets on Dec 18, 2026',
      tier: { name: 'Pro' },
      usage: { percentUsed: 63.7, resetsAt: 1797552000 },
      topupRowLabel: 'Additional tokens',
      topupRowValueLabel: '25% used (7500)',
      topupTotal: 10000,
      topupBalance: 7500,
    },
  }),
].join('\n');

test('parse RSC subscription (primary fields) di reader & worker identik', () => {
  for (const fn of [readerParseRsc, workerParseRsc, (s) => workerParsePayload(s, 'text/x-component')]) {
    const p = fn(RSC_PRIMARY);
    assert.equal(p.weekly_pct, 64);
    assert.equal(p.plan, 'Pro Weekly');
    assert.equal(p.reset_label, 'Dec 18, 2026');
    assert.ok(p.reset_at && p.reset_at.startsWith('2026-12-18'));
    assert.equal(p.extra_tokens, 7500);
    assert.equal(p.extra_pct, 25);
    assert.equal(p.additional_permanent, true);
  }
});

// 3. RSC fallback fields (usageRowValueLabel, resetsAt epoch, tier.name, computed topup %)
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

test('parse RSC subscription (semua fallback: usageRowValueLabel, resetsAt epoch, tier.name, hitung topup %)', () => {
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

// 4. Empty / HTML catch-all returns {} (no fake numbers!)
test('HTML catch-all atau RSC tanpa subscription mengembalikan {} (tanpa angka palsu)', () => {
  assert.deepEqual(workerParsePayload('<!DOCTYPE html><html><title>Muse</title></html>', 'text/html'), {});
  assert.deepEqual(readerParseRsc('0:{"error":"Forbidden"}'), {});
});

// 5. DOM text fallback in reader
test('DOM fallback membaca "% used" & "Weekly limit" bila Server Action gagal', () => {
  const dom = 'Pro plan\nWeekly limit: 48% used\nResets on 2026-12-18T00:00:00Z\nAdditional tokens: 1,250';
  const p = readerParseText(dom);
  assert.equal(p.plan, 'Pro');
  assert.equal(p.weekly_pct, 48);
  assert.equal(p.extra_tokens, 1250);
  assert.equal(p.reset_at, '2026-12-18T00:00:00.000Z');
});

// 6. Live unauthenticated probe to https://muse.ai/ Server Action (no cookie!)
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
console.log('  PASS live unauthenticated POST https://muse.ai/ Server Action -> HTTP ' + pr.status + ' (auth_required)');
passed++;

console.log(`\n==== LIVE TOKEN SERVER ACTION TEST: ${passed} PASS, 0 FAIL ====`);
