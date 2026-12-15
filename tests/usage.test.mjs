import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsagePoller, usageRefreshMs, CodexImageCount, codexUsageWindows, codexImageLimit, codexImageLimitText, claudeUsageWindows, claudeUsageReader } from '../server/usage.mjs';
import { usageWindowView, usageUpdatedText, spendView } from '../client/usage-presentation.js';

const now = Date.parse('2026-10-27T12:00:00Z');
const window = { id: 'primary', label: '5-hour', scope: '', usedPercent: 25, resetsAt: now + 2 * 60 * 60_000 };

test('Codex prefers all metered buckets over the duplicate legacy bucket, with real window lengths', () => {
  const windows = codexUsageWindows({ rateLimits: { primary: { usedPercent: 99 } }, rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now / 1000 + 3600 }, secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: null } },
    other: { limitName: 'Another model', primary: { usedPercent: 81.5, windowDurationMins: 60, resetsAt: now / 1000 + 300 }, secondary: null },
  } });
  assert.deepEqual(windows.map(w => [w.label, w.scope, w.usedPercent]), [['5-hour', '', 0], ['Weekly', '', 42], ['1-hour', 'Another model', 81.5]]);
  assert.equal(windows[0].resetsAt, now + 3600_000);
  assert.equal(windows[1].resetsAt, null);
  assert.deepEqual(codexUsageWindows({ rateLimits: { primary: { usedPercent: null }, secondary: { usedPercent: -1 } } }), []);
  assert.equal(codexUsageWindows({ rateLimits: { primary: { usedPercent: 10, windowDurationMins: null } } })[0].label, 'Primary window');
  assert.throws(() => codexUsageWindows({}), /did not return/);
});

test('Codex images count against a daily allowance learned when one hits the limit, in 24 h windows from its reset', async t => {
  const item = { type: 'imageGeneration', status: 'failed', failure: { type: 'usageLimitExceeded', limitId: 'imagegen_premium', resetsAt: now / 1000 + 3600 } };
  assert.equal(codexImageLimit(item), now + 3600_000);
  assert.equal(codexImageLimit({ ...item, failure: { type: 'other' } }), null);
  assert.equal(codexImageLimit({ type: 'agentMessage' }), null);
  const dir = await mkdtemp(join(tmpdir(), 'codex-images-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'count.json'), images = join(dir, 'generated_images'), day = 86_400_000, reset = now + 3600_000;
  const count = new CodexImageCount({ dir: images, file, now: () => now });
  for (const at of [reset - day - 1, now - 120_000, now - 60_000, now]) count.add(at);
  assert.equal(count.window(), null);
  assert.equal(count.hit(reset), true); assert.equal(count.hit(reset), false); assert.equal(count.allowance, 3);
  const data = { rateLimits: { primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: null } } };
  assert.deepEqual(codexUsageWindows(data, count.window()).map(w => [w.label, w.scope, w.usedPercent, w.resetsAt]), [['Weekly', '', 0, null], ['1-day', 'Images 3/3', 100, reset]]);
  // After the reset a new window starts from it, and the count survives a restart.
  const later = new CodexImageCount({ file, now: () => reset + 10 }); later.add(reset + 5);
  assert.deepEqual(later.window(), { id: 'codex:images', label: '1-day', scope: 'Images 1/3', usedPercent: 100 / 3, resetsAt: reset + day });
  assert.equal(later.window(reset + 2 * day + 1).resetsAt, reset + 3 * day);
  // A new PNG anywhere under generated_images counts.
  await mkdir(images); const seen = new Promise(resolve => count.watch(resolve)); t.after(() => count.close());
  await new Promise(resolve => setTimeout(resolve, 100));
  await mkdir(join(images, 'thread')); await writeFile(join(images, 'thread', 'ig_1.png'), 'x'); await writeFile(join(images, 'thread', 'notes.txt'), 'x');
  await seen; assert.equal(count.times.length, 5);
});

test('codex exec output names the image limit and its reset, however often its JSON was escaped', () => {
  const line = "2026-12-07T23:31:56.905783Z ERROR codex_core::tools::router: error=image generation failed: http 429 Too Many Requests: Some(\"{\\\"error\\\":{\\\"type\\\":\\\"usage_limit_reached\\\",\\\"message\\\":\\\"The usage limit has been reached\\\",\\\"plan_type\\\":\\\"self_serve_business_prolite\\\",\\\"resets_at\\\":1796743169,\\\"eligible_promo\\\":null,\\\"limit_window_minutes\\\":1440,\\\"resets_in_seconds\\\":56853}}\")";
  assert.equal(codexImageLimitText(line), 1796743169000);
  assert.equal(codexImageLimitText(JSON.stringify({ stderr: line })), 1796743169000);
  assert.equal(codexImageLimitText(JSON.stringify(JSON.stringify({ stderr: line }))), 1796743169000);
  assert.equal(codexImageLimitText(line.replace('image generation failed', 'turn failed')), null);
  assert.equal(codexImageLimitText('usage_limit_reached'), null);
});

test('Claude percentages are not multiplied again, and absent windows are not presented as zero', () => {
  const windows = claudeUsageWindows({ five_hour: { utilization: 23.5, resets_at: '2026-10-27T14:00:00Z' }, seven_day: null, seven_day_sonnet: { utilization: 0, resets_at: null }, seven_day_opus: { utilization: '22' }, extra_usage: { utilization: 80 } });
  assert.deepEqual(windows.map(w => [w.label, w.scope, w.usedPercent]), [['5-hour', '', 23.5], ['Weekly', 'Sonnet', 0]]);
  assert.equal(windows[0].resetsAt, now + 2 * 3600_000);
  assert.equal(windows[1].resetsAt, null);
  assert.deepEqual(claudeUsageWindows({ five_hour: null, seven_day: null }), []);
  assert.throws(() => claudeUsageWindows({ error: 'bad response' }), /did not return/);
});

test('Claude model caps come from limits[], once, and only when complete', () => {
  const reset = '2026-10-27T14:00:00Z';
  const fable = { kind: 'weekly_scoped', group: 'weekly', percent: 14, percent_precise: 13.7, resets_at: reset, scope: { model: { id: null, display_name: 'Fable' }, surface: null } };
  const reply = (limits, extra = {}) => ({ five_hour: { utilization: 22, resets_at: reset }, seven_day: { utilization: 9, resets_at: reset }, seven_day_opus: null, ...extra, limits });
  const base = [{ kind: 'session', percent: 22, resets_at: reset, scope: null }, { kind: 'weekly_all', percent: 9, resets_at: reset, scope: null }];
  const windows = claudeUsageWindows(reply([...base, fable]));
  assert.deepEqual(windows.map(w => [w.id, w.label, w.scope, w.usedPercent]), [['five_hour', '5-hour', '', 22], ['seven_day', 'Weekly', '', 9], ['weekly:fable', 'Weekly', 'Fable', 14]]);
  assert.equal(windows[2].resetsAt, now + 2 * 3600_000);
  assert.equal(claudeUsageWindows(reply(null)).length, 2);
  assert.equal(claudeUsageWindows(reply([...base, { ...fable, scope: null }])).length, 2);
  assert.equal(claudeUsageWindows(reply([...base, { ...fable, percent: '14' }])).length, 2);
  const opus = claudeUsageWindows(reply([...base, { ...fable, scope: { model: { display_name: 'Opus' } } }], { seven_day_opus: { utilization: 5, resets_at: null } }));
  assert.equal(opus.filter(w => w.scope === 'Opus').length, 1);
});

test('usage polls on startup and every five minutes; dashboard snapshots never make provider requests', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now });
  let reads = 0;
  const poller = new UsagePoller('codex', 'Codex', async () => { reads++; return [window]; });
  t.after(() => poller.stop());
  poller.start(); poller.start(); await poller.pending.promise;
  assert.equal(reads, 1);
  for (let i = 0; i < 100; i++) poller.snapshot();
  t.mock.timers.tick(usageRefreshMs - 1); await Promise.resolve(); assert.equal(reads, 1);
  t.mock.timers.tick(1); await poller.pending.promise; assert.equal(reads, 2);
  assert.equal(poller.snapshot().updatedAt, now + usageRefreshMs);
  poller.stop(); t.mock.timers.tick(usageRefreshMs * 2); await Promise.resolve(); assert.equal(reads, 2);
});

test('slow requests are deduplicated and failures retain timestamped data without exposing raw errors', async () => {
  let resolve, reads = 0, failure = false, time = now;
  const poller = new UsagePoller('claude', 'Claude Code', async () => {
    reads++; if (failure) throw new Error('secret-token upstream error');
    return new Promise(done => { resolve = done; });
  }, { now: () => time });
  const pending = poller.refresh(); assert.equal(poller.refresh(), pending);
  await Promise.resolve(); assert.equal(reads, 1);
  resolve([window]); await pending; failure = true; time += usageRefreshMs;
  await poller.refresh();
  const snapshot = poller.snapshot();
  assert.equal(snapshot.status, 'stale'); assert.equal(snapshot.updatedAt, now);
  assert.deepEqual(snapshot.windows, [window]); assert.doesNotMatch(JSON.stringify(snapshot), /secret-token/);
  const unavailable = new UsagePoller('claude', 'Claude Code', async () => { throw new Error('failure'); });
  await unavailable.refresh(); assert.equal(unavailable.snapshot().status, 'unavailable');
  assert.equal(unavailable.snapshot().updatedAt, null);
});

test('a read that never answers is given up on, so later polls still ask', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const flush = () => new Promise(done => setImmediate(done));
  let reads = 0, signal;
  const poller = new UsagePoller('claude', 'Claude Code', async value => { reads++; signal = value; return new Promise(() => {}); }, { timeoutMs: 15_000 });
  poller.update([window]);
  poller.refresh(); await flush();
  t.mock.timers.tick(14_999); await flush(); assert.equal(signal.aborted, false);
  t.mock.timers.tick(1); await flush();
  assert.equal(signal.aborted, true);
  const snapshot = poller.snapshot();
  assert.equal(snapshot.status, 'stale'); assert.match(snapshot.detail, /timed out/); assert.deepEqual(snapshot.windows, [window]);
  poller.refresh(); await flush(); assert.equal(reads, 2);
});

test('disconnect and account changes discard late responses and old account data', async () => {
  let resolve, signal;
  const poller = new UsagePoller('codex', 'Codex', async value => { signal = value; return new Promise(done => { resolve = done; }); });
  poller.update([window]);
  const pending = poller.refresh(); await Promise.resolve();
  poller.reset(); assert.equal(signal.aborted, true);
  resolve([{ ...window, usedPercent: 99 }]); await pending;
  assert.deepEqual(poller.snapshot().windows, []); assert.equal(poller.snapshot().updatedAt, null);
  assert.equal(poller.snapshot().status, 'loading');
  // Stopping before the read's microtask also prevents a new outbound request.
  let reads = 0;
  const stopping = new UsagePoller('claude', 'Claude Code', async () => { reads++; return []; });
  const stopped = stopping.refresh(); stopping.stop(); await stopped; assert.equal(reads, 0);
});

async function credentials(t, auth = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ai-control-usage-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const file = join(dir, '.credentials.json');
  await writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken: 'private-test-token', scopes: ['user:profile'], expiresAt: now + 3600_000, ...auth } }));
  return file;
}

test('Claude reads current credentials on each poll and only sends them to the fixed provider endpoint', async t => {
  const file = await credentials(t); const seen = [];
  const read = claudeUsageReader({ credentialsFile: file, now: () => now, fetchUsage: async (url, options) => {
    seen.push(options.headers.Authorization);
    assert.equal(url, 'https://api.anthropic.com/api/oauth/usage');
    assert.equal(options.redirect, 'error'); assert.equal(options.headers['anthropic-beta'], 'oauth-2025-04-20');
    assert.ok(options.signal instanceof AbortSignal);
    return { ok: true, json: async () => ({ five_hour: { utilization: 12, resets_at: '2026-10-27T14:00:00Z' } }) };
  } });
  const result = await read(new AbortController().signal);
  await writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken: 'rotated-test-token' } }));
  await read(new AbortController().signal);
  assert.deepEqual(seen, ['Bearer private-test-token', 'Bearer rotated-test-token']);
  assert.equal(result[0].usedPercent, 12); assert.doesNotMatch(JSON.stringify(result), /token|Bearer/);
});

test('Claude missing, expired and insufficient credentials do not make requests', async t => {
  const file = await credentials(t, { expiresAt: now - 1 }); let calls = 0;
  const read = claudeUsageReader({ credentialsFile: file, now: () => now, fetchUsage: async () => { calls++; } });
  await assert.rejects(read(new AbortController().signal), /expired/);
  await writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken: 'test', scopes: ['user:inference'] } }));
  await assert.rejects(read(new AbortController().signal), /does not provide/);
  await rm(file); await assert.rejects(read(new AbortController().signal), /Sign in/);
  assert.equal(calls, 0);
});

test('Claude handles access errors, throttling and malformed responses as unavailable', async t => {
  const file = await credentials(t);
  for (const status of [401, 403, 429, 503, 200]) {
    const read = claudeUsageReader({ credentialsFile: file, now: () => now, fetchUsage: async () => ({ status, ok: status === 200, json: async () => ({ unexpected: true }) }) });
    const poller = new UsagePoller('claude', 'Claude Code', read);
    await poller.refresh(); assert.equal(poller.snapshot().status, 'unavailable');
    assert.deepEqual(poller.snapshot().windows, []);
    assert.doesNotMatch(JSON.stringify(poller.snapshot()), /private-test-token/);
  }
});

test('usage presentation labels expired data without inventing a reset or hiding over-limit percentages', () => {
  assert.equal(usageWindowView(window, now).resetText, 'Resets in 2h 0m');
  assert.equal(usageWindowView(window, now).resetIn, '2h 0m');
  assert.equal(usageWindowView(window, now).shortLabel, '5h');
  assert.equal(usageWindowView(window, now).resetShortText, new Date(window.resetsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  const weekly = usageWindowView({ ...window, label: 'Weekly', resetsAt: now + 2.5 * 86_400_000 }, now);
  assert.equal(weekly.shortLabel, 'w'); assert.equal(weekly.resetShortText, '2d 12h');
  assert.equal(usageWindowView({ ...window, label: 'Weekly', resetsAt: now + 2 * 86_400_000 }, now).resetShortText, '2d');
  // Within a day, a limit comes back at a time on the clock, whichever limit it is: never at 0.08 of a day.
  const clockAt = at => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  for (const soon of [60_000, 2 * 3_600_000, 23 * 3_600_000]) assert.equal(usageWindowView({ ...window, label: 'Weekly', resetsAt: now + soon }, now).resetShortText, clockAt(now + soon));
  const expired = usageWindowView({ ...window, usedPercent: 101.5, resetsAt: now }, now);
  assert.equal(expired.percentText, '101.5%'); assert.equal(expired.barPercent, 100);
  assert.equal(expired.expired, true); assert.match(expired.resetText, /awaiting refresh/);
  assert.equal(expired.resetShortText, 'due'); assert.equal(expired.resetIn, 'due');
  assert.equal(usageWindowView({ ...window, resetsAt: null }, now).resetText, 'Reset time unavailable');
  assert.equal(usageWindowView({ ...window, resetsAt: null }, now).resetShortText, '—');
  assert.equal(usageWindowView({ ...window, resetsAt: null }, now).resetIn, '—');
  assert.equal(usageWindowView({ ...window, usedPercent: 0 }, now).percentText, '0%');
  assert.match(usageUpdatedText({ updatedAt: now - usageRefreshMs }, now, true), /5m ago · stale/);
  assert.equal(usageUpdatedText({ updatedAt: null, status: 'unavailable' }, now), 'Unavailable');
});

test('a model cap gets a one-letter tag, a named title and a slim cell; other windows keep their labels', () => {
  const fable = usageWindowView({ id: 'weekly:fable', label: 'Weekly', scope: 'Fable', usedPercent: 14, resetsAt: now + 4 * 86_400_000 }, now);
  assert.deepEqual([fable.tag, fable.title, fable.slim], ['F', 'Weekly · Fable', true]);
  const hours = usageWindowView(window, now);
  assert.deepEqual([hours.tag, hours.title, hours.slim], ['5h', '5-hour', false]);
  const sonnet = usageWindowView({ ...window, id: 'seven_day_sonnet', label: 'Weekly', scope: 'Sonnet' }, now);
  assert.deepEqual([sonnet.tag, sonnet.title, sonnet.slim], ['w·Sonnet', 'Weekly · Sonnet', false]);
});

test('usage pace projects the current rate to the reset, once the window is under way', () => {
  const now = Date.parse('2026-10-28T12:00:00Z'), hour = 3_600_000;
  assert.equal(usageWindowView({ label: '5-hour', usedPercent: 40, resetsAt: now + 3 * hour }, now).pace, 100);
  assert.equal(usageWindowView({ label: 'Weekly', usedPercent: 50, resetsAt: now + 3.5 * 24 * hour }, now).paceText, 'On pace for 100% by reset');
  assert.equal(usageWindowView({ label: '5-hour', usedPercent: 5, resetsAt: now + 4.9 * hour }, now).pace, null);
});

test('OpenCode spend reads as a budget gauge when there is one and a plain total when not', () => {
  const now = Date.UTC(2026, 10, 4, 12), account = (budget, extra = {}) => ({ provider: 'opencode', status: 'ready', periods: [{ id: 'today', usd: 2.41 }, { id: 'month', usd: 38.7 }], week: { usd: 17.42 }, budget: { mode: 'weekly', ...budget, spent: 17.42, resetsAt: now + 3 * 86_400_000 }, ...extra });
  assert.equal(spendView({ provider: 'claude', periods: [{ id: 'today', usd: 1 }] }, now), null);
  assert.equal(spendView({ provider: 'opencode', periods: [] }, now), null);
  assert.equal(spendView(undefined, now), null);
  const ok = spendView(account({ usd: 25 }), now);
  assert.deepEqual([ok.unit, ok.label, ok.limit, ok.today, Math.round(ok.usedPercent), ok.near, ok.over, ok.resetShort], ['week', 'Week', 25, 2.41, 70, false, false, '3d']);
  assert.equal(ok.money(ok.left), '≈$7.58');
  assert.equal(ok.text, '≈$17.42 of $25 this week');
  assert.match(ok.detail, /Today ≈\$2\.41\nThis week ≈\$17\.42 of \$25\nBudget resets in 3d 0h/);
  assert.deepEqual([spendView(account({ usd: 20 }), now).near, spendView(account({ usd: 17.42 }), now).near, spendView(account({ usd: 17.42 }), now).over, spendView(account({ usd: 10 }), now).over, spendView(account({ usd: 10 }), now).near], [true, true, false, true, false]);
  const bare = spendView(account({}), now);
  assert.deepEqual([bare.limit, bare.usedPercent, bare.left, bare.over, bare.near, bare.text], [null, null, null, false, false, '≈$17.42 this week']);
  assert.equal(spendView(account({ mode: 'monthly', usd: 100, day: 7 }), now).unit, 'month');
  assert.equal(spendView(account({ usd: 25 }, { status: 'partial' }), now).partial, true);
});
