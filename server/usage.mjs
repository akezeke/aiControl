import { watch, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeCredentials } from './claude-credentials.mjs';

export const usageRefreshMs = 5 * 60_000, usageTimeoutMs = 15_000;
const unavailable = detail => Object.assign(new Error(detail), { usageDetail: detail });
const percent = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const timestamp = value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 8.64e15 ? value : null;

function windowLabel(minutes, fallback) {
  if (minutes === 10080) return 'Weekly';
  if (minutes > 0 && minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes > 0 && minutes % 60 === 0) return `${minutes / 60}-hour`;
  return minutes > 0 ? `${minutes}-minute` : fallback;
}

// Codex's image tool has a daily allowance that account/rateLimits/read leaves out: Codex only names it on an image that
// fails with usageLimitExceeded, and then only its reset.
export const codexImageLimit = item => item?.type === 'imageGeneration' && item.failure?.type === 'usageLimitExceeded' ? timestamp(item.failure.resetsAt * 1000) : null;
// The same limit as `codex exec` prints it, in text a Claude tool call returned (its JSON escaped once or more).
export const codexImageLimitText = text => timestamp(Number(/image generation failed: http 429[^]{0,300}?usage_limit_reached[^]{0,400}?resets_at\W{1,12}(\d{9,11})/.exec(text)?.[1]) * 1000);

export function codexUsageWindows(data, images = null) {
  if (!data || (!data.rateLimits && !data.rateLimitsByLimitId)) throw unavailable('Codex did not return usage limits.');
  const buckets = data.rateLimitsByLimitId && Object.keys(data.rateLimitsByLimitId).length
    ? Object.entries(data.rateLimitsByLimitId) : [[data.rateLimits?.limitId || 'codex', data.rateLimits]];
  return [...buckets.flatMap(([id, bucket]) => ['primary', 'secondary'].flatMap(key => {
    const window = bucket?.[key];
    if (!percent(window?.usedPercent)) return [];
    const scope = id === 'codex' ? '' : bucket.limitName || id;
    return [{ id: `${id}:${key}`, label: windowLabel(window.windowDurationMins, key === 'primary' ? 'Primary window' : 'Secondary window'), scope, usedPercent: window.usedPercent, resetsAt: timestamp(window.resetsAt * 1000) }];
  })),
  ...images ? [images] : []];
}

const day = 86_400_000;
// Every image Codex makes is first written to generated_images/<thread>/, by app-server sessions and `codex exec` alike
// (--ephemeral too, though a wrapper may move it out at once), so each new PNG there is one image against the allowance,
// and what was counted when an image hit the limit is taken as the allowance.
// ponytail: windows are fixed 24 h steps from the last hit's reset (its 429 says limit_window_minutes 1440; Dec 2026: the
// 698 images after 15:19:29 hit a limit that reset at 15:19:29 next day, the 23 just before did not count). Before a first
// hit neither the window nor the allowance is known, so nothing shows; one more hit corrects an allowance counted short.
export class CodexImageCount {
  constructor({ dir = null, file = null, now = Date.now } = {}) {
    this.dir = dir; this.file = file; this.now = now; this.names = new Set(); this.times = []; this.resetsAt = null; this.allowance = null;
    try { const saved = JSON.parse(readFileSync(file, 'utf8')); this.times = saved.times.filter(Number.isFinite); this.resetsAt = timestamp(saved.resetsAt); this.allowance = saved.allowance > 0 ? saved.allowance : null; }
    catch { /* nothing counted yet */ }
  }
  watch(onImage) {
    if (!this.dir || this.watcher) return;
    try {
      this.watcher = watch(this.dir, { recursive: true }, (event, name) => {
        if (event !== 'rename' || !name?.endsWith('.png') || this.names.has(name) || !existsSync(join(this.dir, name))) return;
        this.names.add(name); this.add(this.now()); onImage();
      }).on('error', () => {});
    } catch { /* Codex has made no image here yet */ }
  }
  close() { this.watcher?.close(); this.watcher = null; }
  add(at) { this.times = [...this.times.filter(t => t > at - day), at]; this.save(); }
  hit(resetsAt, now = this.now()) {
    if (!(resetsAt > now) || resetsAt === this.resetsAt) return false;
    this.resetsAt = resetsAt; this.allowance = this.times.filter(t => t >= resetsAt - day).length || this.allowance; this.save();
    return true;
  }
  window(now = this.now()) {
    if (!this.resetsAt) return null;
    const blocked = now < this.resetsAt, resetsAt = this.resetsAt + Math.max(0, Math.floor((now - this.resetsAt) / day) + 1) * day;
    if (!blocked && !this.allowance) return null;
    const used = this.times.filter(t => t >= resetsAt - day).length;
    return { id: 'codex:images', label: '1-day', scope: this.allowance ? `Images ${used}/${this.allowance}` : 'Images', usedPercent: blocked ? 100 : Math.min(100, used * 100 / this.allowance), resetsAt };
  }
  save() {
    if (this.file) try { writeFileSync(this.file, JSON.stringify({ resetsAt: this.resetsAt, allowance: this.allowance, times: this.times }), { mode: 0o600 }); }
    catch { /* the count goes on in memory */ }
  }
}

export function claudeUsageWindows(data) {
  if (!data || typeof data !== 'object' || !Object.keys(data).some(key => /^(five_hour|seven_day(?:_[a-z0-9_]+)?)$/.test(key))) throw unavailable('Claude did not return usage limits.');
  const resetsAt = value => timestamp(typeof value === 'string' ? Date.parse(value) : null);
  const windows = Object.entries(data).flatMap(([id, window]) => {
    if (!/^(five_hour|seven_day(?:_[a-z0-9_]+)?)$/.test(id) || !percent(window?.utilization)) return [];
    const scope = { seven_day_opus: 'Opus', seven_day_sonnet: 'Sonnet', seven_day_oauth_apps: 'OAuth apps', seven_day_overage_included: 'Included extra usage' }[id]
      || (id.startsWith('seven_day_') ? id.slice(10).replaceAll('_', ' ') : '');
    return [{ id, label: id === 'five_hour' ? '5-hour' : 'Weekly', scope, usedPercent: window.utilization, resetsAt: resetsAt(window.resets_at) }];
  });
  // Per-model weekly caps such as Fable's are reported only in limits[];
  // a model the older seven_day_<model> keys already cover is skipped.
  const named = new Set(windows.map(window => window.scope.toLowerCase()));
  for (const entry of Array.isArray(data.limits) ? data.limits : []) {
    const scope = entry?.scope?.model?.display_name || entry?.scope?.surface?.display_name;
    if (entry?.kind !== 'weekly_scoped' || !percent(entry.percent) || typeof scope !== 'string' || !scope.trim() || named.has(scope.toLowerCase())) continue;
    named.add(scope.toLowerCase());
    windows.push({ id: `weekly:${scope.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`, label: 'Weekly', scope, usedPercent: entry.percent, resetsAt: resetsAt(entry.resets_at) });
  }
  return windows;
}

// Credentials stay on the server. Read the current CLI token on every refresh;
// let Claude Code own token renewal so we never race its refresh-token rotation.
export function claudeUsageReader({ credentialsFile = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), '.credentials.json'), readCredentials = claudeCredentials, fetchUsage = fetch, now = Date.now } = {}) {
  return async signal => {
    let auth;
    try { auth = (await readCredentials(credentialsFile)).claudeAiOauth; }
    catch { throw unavailable('Sign in to Claude Code on this computer to see usage.'); }
    if (typeof auth?.accessToken !== 'string' || !auth.accessToken) throw unavailable('Sign in to Claude Code on this computer to see usage.');
    if (typeof auth.expiresAt === 'number' && auth.expiresAt <= now()) throw unavailable('Claude login expired. Open Claude Code to renew it.');
    if (Array.isArray(auth.scopes) && !auth.scopes.includes('user:profile')) throw unavailable('This Claude login does not provide account usage.');
    const response = await fetchUsage('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${auth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
      redirect: 'error', signal, // UsagePoller times the request out
    });
    if (response.status === 401 || response.status === 403) throw unavailable('Claude usage access was refused. Check your login in Claude Code.');
    if (response.status === 429) throw unavailable('Claude usage is temporarily rate limited. Retrying in five minutes.');
    if (!response.ok) throw unavailable('Claude usage is unavailable. Retrying in five minutes.');
    return claudeUsageWindows(await response.json());
  };
}

// One server-side poll per provider, shared by every dashboard tab. Failed
// requests retain the last successful values and timestamp, explicitly stale.
export class UsagePoller {
  constructor(provider, name, read, { now = Date.now, intervalMs = usageRefreshMs, timeoutMs = usageTimeoutMs } = {}) {
    this.provider = provider; this.name = name; this.read = read; this.now = now; this.intervalMs = intervalMs; this.timeoutMs = timeoutMs;
    this.windows = []; this.updatedAt = null; this.status = 'loading'; this.detail = 'Loading usage…'; this.revision = 0;
  }
  start() {
    if (this.timer) return;
    this.refresh();
    this.timer = setInterval(() => this.refresh(), this.intervalMs);
    this.timer.unref?.();
  }
  update(windows) {
    this.revision++;
    this.windows = windows; this.updatedAt = this.now(); this.status = 'ready';
    this.detail = windows.length ? '' : 'No usage windows reported for this account.';
  }
  refresh() {
    if (this.pending) return this.pending.promise;
    const request = { controller: new AbortController(), revision: this.revision };
    this.pending = request;
    // A read that never settles would hold `pending` and skip every later poll, so give up on it after timeoutMs.
    // A plain timer: Node 22 lets a garbage collection drop an AbortSignal.timeout combined with AbortSignal.any.
    let timer;
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => { request.controller.abort(); reject(unavailable(`${this.name} usage timed out. Retrying in five minutes.`)); }, this.timeoutMs);
      timer.unref?.();
    });
    request.promise = Promise.race([Promise.resolve().then(() => {
      if (this.pending === request) return this.read(request.controller.signal);
    }), timedOut]).then(windows => {
      if (this.pending === request && this.revision === request.revision) this.update(windows);
    }).catch(error => {
      if (this.pending !== request || this.revision !== request.revision) return;
      this.status = this.updatedAt !== null ? 'stale' : 'unavailable';
      this.detail = error.usageDetail || `${this.name} usage could not be refreshed. Retrying in five minutes.`;
    }).finally(() => { clearTimeout(timer); if (this.pending === request) this.pending = null; });
    return request.promise;
  }
  stop(detail = 'Usage updates are disconnected.') {
    clearInterval(this.timer); this.timer = null;
    this.pending?.controller.abort(); this.pending = null;
    this.status = this.updatedAt !== null ? 'stale' : 'unavailable'; this.detail = detail;
  }
  reset() {
    this.stop(); this.windows = []; this.updatedAt = null; this.status = 'loading'; this.detail = 'Loading usage…'; this.revision++;
  }
  snapshot() {
    const overdue = this.updatedAt !== null && this.now() - this.updatedAt > this.intervalMs * 2;
    return { provider: this.provider, name: this.name, windows: this.windows, updatedAt: this.updatedAt, status: overdue && this.status === 'ready' ? 'stale' : this.status, detail: overdue && this.status === 'ready' ? 'Waiting for fresh usage data.' : this.detail };
  }
}
