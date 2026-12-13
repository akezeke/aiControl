import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeMessaging, spawnAgent, paneStates, updateCodex, terminalDialog } from '../server/claude-messaging.mjs';
import { ClaudeAdapter } from '../server/claude.mjs';
import { RequestStore, slashCommand } from '../server/requests.mjs';

const record = { pid: 123, procStart: '456', sessionId: '11111111-2222-3333-4444-555555555555', peerProtocol: 1, messagingSocketPath: '/run/user/1000/cc-socks/123.sock' };
const body = { text: 'Continue with **this**.\nKeep the settings.', mode: 'send', clientMessageId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' };

function fixture(options = {}) {
  const frames = [], sockets = [];
  class Socket extends EventEmitter {
    end(frame, callback) { frames.push(frame); queueMicrotask(callback); }
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('close'); } }
  }
  const adapter = new ClaudeMessaging({
    uid: 1000, timeoutMs: 25, alive: async () => true, canonical: async path => path,
    stat: async path => ({ uid: 1000, mode: path.endsWith('.sock') ? 0o600 : 0o700, isSocket: () => path.endsWith('.sock'), isDirectory: () => !path.endsWith('.sock') }),
    openSocket() { const socket = new Socket(); sockets.push(socket); queueMicrotask(() => socket.emit('connect')); return socket; },
    ...options,
  });
  return { adapter, frames, sockets };
}

test('Claude inbox gets a session-targeted user frame without permission or command overrides', async () => {
  const { adapter, frames } = fixture();
  const result = await adapter.send(record, body);
  assert.equal(result.status, 'submitted');
  assert.equal(frames.length, 1);
  assert.ok(frames[0].endsWith('\n'));
  assert.deepEqual(JSON.parse(frames[0]), {
    type: 'user', session_id: record.sessionId, uuid: body.clientMessageId, msgV: 1,
    msg_id: `cc-msg-${body.clientMessageId.replaceAll('-', '')}`, priority: 'next',
    message: { role: 'user', content: body.text },
  });
  assert.equal(adapter.sockets.size, 0);
});

test('double clicks share a submission, but reusing its ID with other text is rejected', async () => {
  const { adapter, frames } = fixture();
  const results = await Promise.all([adapter.send(record, body), adapter.send(record, body)]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(frames.length, 1);
  await assert.rejects(adapter.send(record, { ...body, text: 'Other' }), e => e.status === 409);
});

test('slash commands that a path would only look like are told apart, and the inbox refuses real ones', async () => {
  assert.deepEqual(['/clear', ' /model gpt-x', '/compact\n', '/home/me/app is broken', 'fix /clear later', '/'].map(slashCommand), ['/clear', '/model', '/compact', '', '', '']);
  const { adapter, frames } = fixture();
  await assert.rejects(adapter.send(record, { ...body, text: '/clear' }), e => e.status === 409 && /terminal/.test(e.message));
  assert.equal(frames.length, 0);
  assert.equal((await adapter.send(record, { ...body, text: '/home/me/app is broken' })).status, 'submitted');
});

test('Claude rejects unsafe inbox paths, wrong owners, open permissions and stale processes', async () => {
  const { adapter, frames } = fixture();
  for (const path of ['/tmp/other/123.sock', '/run/user/1000/cc-socks/other.sock', '/run/user/1000/cc-socks/../123.sock']) assert.equal(await adapter.available({ ...record, messagingSocketPath: path }), '');
  assert.equal(await adapter.available({ ...record, peerProtocol: 2 }), '');
  assert.equal(await adapter.available({ ...record, procStart: undefined }), '');
  assert.equal(await fixture({ canonical: async () => '/tmp/elsewhere.sock' }).adapter.available(record), '');
  assert.equal(await fixture({ stat: async () => ({ uid: 999, mode: 0o600, isSocket: () => true, isDirectory: () => true }) }).adapter.available(record), '');
  assert.equal(await fixture({ stat: async () => ({ uid: 1000, mode: 0o777, isSocket: () => true, isDirectory: () => true }) }).adapter.available(record), '');
  await assert.rejects(fixture({ alive: async () => false }).adapter.send(record, body), e => e.status === 409);
  assert.equal(frames.length, 0);
});

test('a process that exits while connecting cannot receive the message', async () => {
  let checks = 0;
  const { adapter, frames } = fixture({ alive: async () => ++checks === 1 });
  await assert.rejects(adapter.send(record, body), e => e.status === 503);
  assert.equal(frames.length, 0);
});

test('macOS inboxes allow the system /tmp alias while rejecting redirected sockets and directories', async () => {
  const canonical = async path => path.replace(/^\/tmp\//, '/private/tmp/');
  for (const path of ['/tmp/cc-socks/123.sock', '/tmp/cc-socks-1000/123.sock', '/private/tmp/cc-socks/123.sock', '/private/tmp/cc-socks-1000/123.sock']) {
    const macRecord = { ...record, procStart: 'Fri Oct  9 08:04:02 2026', messagingSocketPath: path };
    const { adapter, frames } = fixture({ platform: 'darwin', canonical });
    assert.equal(await adapter.available(macRecord), 'inbox');
    assert.equal((await adapter.send(macRecord, body)).status, 'submitted');
    assert.equal(frames.length, 1);
    assert.equal(await fixture({ platform: 'darwin', canonical: async () => '/private/tmp/other/123.sock' }).adapter.available(macRecord), '');
    assert.equal(await fixture({ platform: 'darwin', canonical, stat: async () => ({ uid: 1000, mode: 0o777, isSocket: () => true, isDirectory: () => true }) }).adapter.available(macRecord), '');
  }
  assert.equal(await fixture({ platform: 'darwin', canonical }).adapter.available({ ...record, messagingSocketPath: '/private/tmp/cc-socks-999/123.sock' }), '');
});

test('delivery failures after writing remain unconfirmed and cannot be automatically replayed', async () => {
  let writes = 0;
  const { adapter } = fixture({ openSocket() {
    const socket = new EventEmitter();
    socket.destroy = () => socket.emit('close');
    socket.end = () => { writes++; queueMicrotask(() => socket.emit('error', new Error('lost'))); };
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  } });
  await assert.rejects(adapter.send(record, body), e => e.status === 504 && /unconfirmed/.test(e.message));
  await assert.rejects(adapter.send(record, body), e => e.status === 504);
  assert.equal(writes, 1);
});

test('connection failures before writing can retry, and a silent socket times out', async () => {
  let attempts = 0;
  const { adapter } = fixture({ openSocket() { attempts++; throw new Error('refused'); } });
  await assert.rejects(adapter.send(record, body), e => e.status === 503);
  await assert.rejects(adapter.send(record, body), e => e.status === 503);
  assert.equal(attempts, 2);
  const silent = fixture({ openSocket() { const socket = new EventEmitter(); socket.destroy = () => socket.emit('close'); return socket; } });
  await assert.rejects(silent.adapter.send(record, body), e => e.status === 503);
  assert.equal(silent.adapter.sockets.size, 0);
});

test('shutdown cancels pending connections and invalid bodies never open a socket', async () => {
  const silent = fixture({ openSocket() { const socket = new EventEmitter(); socket.destroy = () => socket.emit('close'); return socket; } });
  const pending = silent.adapter.send(record, body);
  await new Promise(resolve => setImmediate(resolve));
  silent.adapter.stop();
  await assert.rejects(pending, e => e.status === 503);
  const { adapter, sockets } = fixture();
  for (const invalid of [{ ...body, text: '' }, { ...body, text: 'x'.repeat(12001) }, { ...body, mode: 'queue' }, { ...body, clientMessageId: 'bad' }]) await assert.rejects(adapter.send(record, invalid), e => e.status === 400);
  assert.equal(sockets.length, 0);
});

test('Claude adapter checks the live registration and leaves waiting permissions untouched', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aicontrol-claude-send-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'sessions'));
  const path = join(dir, 'sessions', `${record.pid}.json`);
  await writeFile(path, JSON.stringify({ ...record, cwd: '/work/project', name: 'project-01', status: 'idle' }));
  const calls = [], store = new RequestStore();
  const adapter = new ClaudeAdapter(store, '/unused.sock', { sessionsDir: join(dir, 'sessions'), alive: async () => true, messaging: { available: async () => true, send: async (...args) => { calls.push(args); return { status: 'submitted' }; }, stop() {} } });
  await adapter.refresh();
  assert.equal(adapter.list()[0].messaging.send, true);
  assert.equal(await adapter.sendMessage(record.sessionId, body).then(r => r.status), 'submitted');
  const requestId = store.add({ sessionId: `claude:${record.sessionId}`, provider: 'claude', kind: 'permission', actions: [{ value: 'accept' }] }, () => {}, 'pending');
  await assert.rejects(adapter.sendMessage(record.sessionId, body), e => e.status === 409);
  assert.equal(store.list()[0].id, requestId);
  store.removeSource('pending');
  await writeFile(path, JSON.stringify({ ...record, sessionId: 'other-session' }));
  await assert.rejects(adapter.sendMessage(record.sessionId, body), e => e.status === 409);
  assert.equal(calls.length, 1);
  assert.ok(adapter.transcripts.visibleIds.get(record.sessionId).has(body.clientMessageId));
});

const paneRecord = { ...record, status: 'idle', tmux: 'work:@2.%7' };
// A fake pane: the paste lands in Claude's input line, and each Enter submits it unless `lostEnters` swallow it.
function tmuxFixture({ lostEnters = 0, typed = '', ...options } = {}) {
  const calls = [];
  let input = typed;
  const tmux = async (args, stdin) => {
    if (args[0] !== 'capture-pane') calls.push(stdin === undefined ? args : [...args, stdin]);
    if (args[0] === 'display-message') return '100\n';
    if (args[0] === 'load-buffer') input = stdin;
    if (args[0] === 'send-keys' && lostEnters-- <= 0) input = '';
    if (args[0] === 'capture-pane') return `history\n────\n❯ ${input.replace(/\n/g, ' ')}\n────\n  ⏵⏵ auto mode on`;
    return '';
  };
  return { calls, ...fixture({ tmux, parent: async pid => pid === 123 ? 100 : 1, pollMs: 1, settleMs: 40, ...options }) };
}

test('tmux sessions get the message typed as the user, as one bracketed paste and Enter', async () => {
  const { adapter, calls, frames } = tmuxFixture();
  assert.equal(await adapter.available(paneRecord), 'tmux');
  const result = await adapter.send(paneRecord, { ...body, text: 'Line one\r\nLine two\x1b[201~' });
  assert.equal(result.status, 'sent');
  const buffer = `ai-control-${body.clientMessageId}`;
  assert.deepEqual(calls, [
    ['display-message', '-p', '-t', '%7', '#{pane_pid}'],
    ['copy-mode', '-q', '-t', '%7'],
    ['load-buffer', '-b', buffer, '-', 'Line one\nLine two[201~'],
    ['paste-buffer', '-d', '-p', '-r', '-b', buffer, '-t', '%7'],
    ['send-keys', '-t', '%7', 'Enter'],
  ]);
  assert.equal(frames.length, 0);
});

test('an Enter that a slow session misses is pressed again only while the text is still in the input', async () => {
  const retried = tmuxFixture({ lostEnters: 1 });
  assert.equal((await retried.adapter.send(paneRecord, body)).status, 'sent');
  assert.equal(retried.calls.filter(args => args[0] === 'send-keys').length, 2);
  const stuck = tmuxFixture({ lostEnters: 99 });
  await assert.rejects(stuck.adapter.send(paneRecord, body), e => e.status === 504 && /not submitted/.test(e.message));
  assert.equal(stuck.calls.filter(args => args[0] === 'send-keys').length, 3);
  assert.equal(stuck.calls.filter(args => args[0] === 'paste-buffer').length, 1);
});

test('tmux typing refuses open dialogs and falls back to the inbox when the pane moved', async () => {
  const { adapter, calls } = tmuxFixture();
  for (const status of [{ status: 'waiting' }, { status: 'busy', waitingFor: 'permission' }]) await assert.rejects(adapter.send({ ...paneRecord, ...status }, body), e => e.status === 409);
  assert.equal(calls.length, 0);
  const moved = tmuxFixture({ parent: async () => 1 });
  assert.equal((await moved.adapter.send(paneRecord, body)).status, 'submitted');
  assert.equal(moved.calls.length, 1);
  assert.equal(moved.frames.length, 1);
});

test('an unknown status such as shell types only while Claude’s prompt box shows, not the agent picker below it', async () => {
  // The first Enter is lost: the text is still in the prompt, so it must be pressed again.
  const picker = tmuxFixture({ lostEnters: 1 });
  const tmux = picker.adapter.tmux;
  picker.adapter.tmux = async (args, stdin) => { const out = await tmux(args, stdin); return args[0] === 'capture-pane' ? `${out}\n  ↑/↓ to select\n❯ ● main\n  ◯ general-purpose` : out; };
  assert.equal((await picker.adapter.send({ ...paneRecord, status: 'shell' }, body)).status, 'sent');
  assert.equal(picker.calls.filter(args => args[0] === 'send-keys').length, 2);
  const dialog = tmuxFixture({ tmux: async args => args[0] === 'display-message' ? '100\n' : args[0] === 'capture-pane' ? 'Allow Bash?\n❯ 1. Yes\n  2. No' : '' });
  await assert.rejects(dialog.adapter.send({ ...paneRecord, status: 'shell' }, body), e => e.status === 409);
});

test('a failed Enter after pasting is unconfirmed and never retyped', async () => {
  const { adapter, calls } = tmuxFixture({ tmux: async args => { if (args[0] !== 'capture-pane') calls.push(args); if (args[0] === 'send-keys') throw new Error('gone'); return args[0] === 'display-message' ? '100' : ''; } });
  await assert.rejects(adapter.send(paneRecord, body), e => e.status === 504);
  await assert.rejects(adapter.send(paneRecord, body), e => e.status === 504);
  assert.equal(calls.filter(args => args[0] === 'paste-buffer').length, 1);
});

test('a new Codex takes its update prompt’s Update now and starts again; a started Codex or a trust question is left alone', async () => {
  const run = screens => {
    const calls = []; let at = 0;
    return { calls, tmux: async args => { if (args[0] === 'capture-pane') return screens[at]; calls.push(args.slice(3)); at++; return ''; } };
  };
  const update = run(['Update available · 0.164.0 → 0.165.0\n› 1. Update now (runs `npm install -g @openai/codex`)\n  2. Skip', 'Updating Codex…\n🎉 Update ran successfully! Please restart Codex.\n$ ', '› Ask Codex to do anything']);
  assert.equal(await updateCodex('%9', { tmux: update.tmux, pollMs: 1 }), true);
  assert.deepEqual(update.calls, [['Enter'], ['codex', 'Enter']]);
  for (const screen of ['› Ask Codex to do anything', '› 1. Trust and continue\n  2. Quit', 'Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, quit\n  Press enter to continue', 'Update available\n  1. Update now\n› 2. Skip']) {
    const other = run([screen]);
    assert.equal(await updateCodex('%9', { tmux: other.tmux, pollMs: 1, startMs: 20 }), false);
    assert.deepEqual(other.calls, []);
  }
  // As Codex 0.172 starts: its prompt first, the dialog over it a moment later.
  const screens = ['› Ask Codex to do anything', 'Update available · 0.172.0 → 0.174.0\n› 1. Update now (runs `npm install -g @openai/codex`)\n  2. Skip\n  3. Skip until next version', 'Updating Codex…', '🎉 Update ran successfully! Please restart Codex.\n$ '];
  const late = { calls: [], at: 0 };
  late.tmux = async args => { if (args[0] === 'capture-pane') return screens[Math.min(late.at++, screens.length - 1)]; late.calls.push(args.slice(3)); return ''; };
  assert.equal(await updateCodex('%9', { tmux: late.tmux, pollMs: 1, command: 'codex --remote unix://' }), true);
  assert.deepEqual(late.calls, [['Enter'], ['codex --remote unix://', 'Enter']]);
});

test('new agents open in the tmux session working in the project, never the server’s own', async () => {
  const run = panes => { const calls = []; return { calls, tmux: async args => { calls.push(args); return args[0] === 'list-panes' ? panes : args[0] === 'display-message' ? '3\t4242\n' : '%42\n'; } }; };
  const shared = run('aiControl\t/w/aiControl\nwork\t/w/app\nwork\t/w/aiControl\n');
  assert.deepEqual(await spawnAgent('/w/aiControl', 'claude', { tmux: shared.tmux }), { session: 'work', pane: '%42', window: '3', shell: 4242 });
  assert.deepEqual(shared.calls.slice(1, 3), [['new-window', '-t', '=work:', '-d', '-c', '/w/aiControl', '-n', 'claude', '-P', '-F', '#{pane_id}'], ['send-keys', '-t', '%42', 'claude', 'Enter']]);
  const fresh = run('aiControl\t/w/aiControl\n');
  assert.equal((await spawnAgent('/w/aiControl', 'codex', { tmux: fresh.tmux, update: async () => {} })).session, 'aiControl-agents');
  // Sized, so Claude's whole prompt box fits while no client is attached.
  assert.deepEqual(fresh.calls[1].slice(0, 7), ['new-session', '-s', 'aiControl-agents', '-x', '160', '-y', '50']);
  assert.deepEqual(fresh.calls[2].slice(3), ['codex', 'Enter']);
  const reviewed = run('');
  await spawnAgent("/w/it's here", 'codex', { approveForMe: true, tmux: reviewed.tmux, update: async () => {} });
  assert.ok(reviewed.calls[1].includes("/w/it's here"));
  assert.deepEqual(reviewed.calls[2].slice(3), ['codex --remote unix:// --cd "$PWD" --approve-for-me', 'Enter']);
  assert.equal((await spawnAgent('/w/my.app', 'codex', { tmux: run('').tmux, update: async () => {} })).session, 'my_app');
  await assert.rejects(spawnAgent('/w/app', 'sh', { tmux: run('').tmux }), /Unknown agent/);
  const personal = run('');
  await spawnAgent('/w/app', 'claude', { tmux: personal.tmux, configDir: "/home/u/.claude-it's" });
  assert.deepEqual(personal.calls[2].slice(3), ["CLAUDE_CONFIG_DIR='/home/u/.claude-it'\\''s' claude", 'Enter']);
  const off = run('');
  await spawnAgent('/w/app', 'claude', { tmux: off.tmux, configDir: '/home/u/.claude-work', codeModeOff: true });
  assert.equal(off.calls[2][3], "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=0 CLAUDE_CONFIG_DIR='/home/u/.claude-work' claude");
  const saved = run('work\t/w/app\n');
  await spawnAgent('/w/app', 'claude', { tmux: saved.tmux, model: 'opus', effort: 'high' });
  assert.equal(saved.calls[2][3], "claude --model 'opus' --effort 'high'");
  const chosen = run('work\t/w/app\n');
  await spawnAgent('/w/app', 'claude', { tmux: chosen.tmux, sessionId: '11111111-2222-3333-4444-555555555555' });
  assert.equal(chosen.calls[2][3], 'claude --session-id 11111111-2222-3333-4444-555555555555');
  await assert.rejects(spawnAgent('/w/app', 'claude', { tmux: chosen.tmux, sessionId: 'x; exit' }), /Invalid/);
  const open = run('work\t/w/app\n');
  await spawnAgent('/w/app', 'opencode', { tmux: open.tmux, sessionId: 'ses_created' });
  assert.equal(open.calls[1][0], 'new-window'); assert.match(open.calls[2][3], /opencode-terminal\.mjs' 'ses_created'$/);
  await assert.rejects(spawnAgent('/w/app', 'opencode', { tmux: open.tmux, sessionId: 'ses_id; exit' }), /Invalid/);
});

test('a pane runs what was typed into it until its shell is back at the prompt, and is gone once closed or reused', async () => {
  const tmux = async args => { assert.deepEqual(args, ['list-panes', '-a', '-F', '#{pane_id}\t#{pane_pid}']); return '%1\t101\n%2\t102\n%3\t999\n'; };
  const foreground = async pid => pid === 101;
  const states = await paneStates([{ pane: '%1', shell: 101 }, { pane: '%2', shell: 102 }, { pane: '%3', shell: 103 }, { pane: '%4', shell: 104 }], { tmux, foreground });
  assert.deepEqual([...states], [['%1', 'running'], ['%2', 'idle'], ['%3', 'gone'], ['%4', 'gone']]);
  assert.deepEqual([...await paneStates([{ pane: '%1', shell: 0 }], { tmux, foreground })], [['%1', 'running']]);
  // No server means no panes; no answer in time says nothing.
  const failing = fields => async () => { throw Object.assign(new Error('tmux'), fields); };
  assert.deepEqual([...await paneStates([{ pane: '%1', shell: 101 }], { tmux: failing({ code: 1 }), foreground })], [['%1', 'gone']]);
  assert.equal(await paneStates([{ pane: '%1', shell: 101 }], { tmux: failing({ code: null, killed: true }), foreground }), null);
});

test('Stop sends Escape only to a busy, verified pane; effort is typed as /effort', async () => {
  const idle = tmuxFixture();
  await assert.rejects(idle.adapter.interrupt(paneRecord), /not working/);
  assert.equal(idle.calls.some(args => args.includes('Escape')), false);
  const busy = tmuxFixture();
  await busy.adapter.interrupt({ ...paneRecord, status: 'busy' });
  assert.deepEqual(busy.calls.at(-1), ['send-keys', '-t', '%7', 'Escape']);
  await assert.rejects(busy.adapter.interrupt({ ...paneRecord, status: 'busy', waitingFor: 'permission' }), /waiting on a prompt/);
  const effort = tmuxFixture();
  await effort.adapter.setEffort(paneRecord, 'high');
  assert.equal(effort.calls.find(args => args[0] === 'load-buffer').at(-1), '/effort high');
  await assert.rejects(effort.adapter.setEffort(paneRecord, 'turbo; rm -rf'), /Unknown effort/);
});

test('model settings never overwrite a terminal draft or type unvalidated commands', async () => {
  const selected = tmuxFixture(); await selected.adapter.setModel(paneRecord, 'claude-test[1m]');
  assert.equal(selected.calls.find(args => args[0] === 'load-buffer').at(-1), '/model claude-test[1m]');
  await assert.rejects(selected.adapter.setModel(paneRecord, 'opus\n/exit'), /Invalid model/);
  const draft = tmuxFixture({ typed: 'unfinished draft' });
  await assert.rejects(draft.adapter.setModel(paneRecord, 'opus'), /draft/);
  assert.equal(draft.calls.some(args => args[0] === 'load-buffer'), false);
});

test('the prompt reads empty under Claude’s dim placeholder, and only a prompt between two rules counts', async () => {
  const read = rows => new ClaudeMessaging({ tmux: async args => args[0] === 'capture-pane' ? rows.join('\n') : '' }).inputText('%7');
  // As captured: attributes run on into the next row, and the prompt is followed by a no-break space.
  assert.equal(await read(['> an earlier prompt', '\x1b[38;5;244m────', '\x1b[39m❯\u00a0\x1b[2mTry "write a test"', '\x1b[0m\x1b[38;5;244m────', '\x1b[39m  ⏵⏵ auto mode on']), '');
  assert.equal(await read(['────', '❯\u00a0\x1b[38;5;2mfix the \x1b[1;38;2;2;2;2mtests\x1b[22m', '────']), 'fix the tests');
  assert.equal(await read(['────', '❯ /exit', '────']), '/exit');
  // Typing a slash command opens its menu under the box, the match marked with its own ❯.
  assert.equal(await read(['────', '❯ /exit', '────', '  ❯ /exit       Exit the CLI', '    /context    Visualize current context usage']), '/exit');
  assert.equal(await read(['────', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No']), null);
  assert.equal(await read(['user@host:~$ ']), null);
});

test('only a verified idle Claude pane exposes its dim prompt suggestion', async () => {
  const screen = text => `────\n❯\u00a0\x1b[2m${text}\x1b[0m\n────`;
  let capture = screen('Run the tests and fix failures');
  const { adapter } = tmuxFixture({ tmux: async args => args[0] === 'display-message' ? '100' : args[0] === 'capture-pane' ? capture : '' });
  assert.equal(await adapter.suggestion(paneRecord), 'Run the tests and fix failures');
  capture = screen('Try "write a test"');
  assert.equal(await adapter.suggestion(paneRecord), '');
  capture = '────\n❯ typed \x1b[2mcompletion\x1b[0m\n────';
  assert.equal(await adapter.suggestion(paneRecord), '');
  capture = screen('Run the tests');
  assert.equal(await adapter.suggestion({ ...paneRecord, status: 'busy' }), '');
  assert.equal(await adapter.suggestion({ ...paneRecord, parkedJobId: 'job' }), '');
  adapter.parent = async () => 1;
  assert.equal(await adapter.suggestion(paneRecord), '');
});

test('only commands Claude’s Bash tool started count as running, named by what they run', async () => {
  const processes = async () => [
    { pid: 123, ppid: 1, args: 'claude' },
    { pid: 200, ppid: 123, args: '/bin/bash -c source /home/u/.claude/shell-snapshots/snapshot-bash-1.sh && eval npm run dev' },
    { pid: 201, ppid: 200, args: 'npm run dev' },
    { pid: 300, ppid: 123, args: 'node mcp-server.js' },
    { pid: 400, ppid: 999, args: '/bin/bash -c source /home/u/.claude/shell-snapshots/snapshot-bash-2.sh && eval sleep 9' },
  ];
  assert.deepEqual(await new ClaudeMessaging({ processes }).commands(123), ['npm run dev']);
});

test('Fire types /exit only into an empty prompt, rechecks before Enter and waits for Claude to go', async () => {
  let calls;
  const fired = tmuxFixture({ alive: async () => !calls.some(args => args.at(-1) === 'Enter') });
  calls = fired.calls;
  assert.deepEqual(await fired.adapter.fire(paneRecord, async () => { calls.push(['recheck']); }), { ok: true });
  assert.deepEqual(calls.map(args => args[0]), ['display-message', 'copy-mode', 'load-buffer', 'paste-buffer', 'recheck', 'send-keys']);
  assert.equal(calls[2].at(-1), '/exit');

  const draft = tmuxFixture({ typed: 'half a thought' });
  await assert.rejects(draft.adapter.fire(paneRecord, async () => {}), /draft/);
  assert.equal(draft.calls.some(args => args[0] === 'paste-buffer'), false);
  await assert.rejects(tmuxFixture().adapter.fire({ ...paneRecord, status: 'busy' }, async () => {}), /working/);

  // Something started meanwhile: /exit is wiped and Enter never pressed.
  const busy = tmuxFixture();
  await assert.rejects(busy.adapter.fire(paneRecord, async () => { throw new Error('busy now'); }), /busy now/);
  assert.deepEqual(busy.calls.filter(args => args[0] === 'send-keys').map(args => args.slice(3)), [Array(5).fill('BSpace')]);

  const stays = tmuxFixture({ exitMs: 20 });
  await assert.rejects(stays.adapter.fire(paneRecord, async () => {}), e => e.status === 504 && /still running/.test(e.message));
});

test('Fire outside tmux sends SIGTERM to an interactive Claude after the recheck, and waits for it to go', async () => {
  const terminal = { ...record, status: 'idle', kind: 'interactive' };
  let calls = [];
  const { adapter } = fixture({ pollMs: 1, alive: async () => !calls.includes('SIGTERM'), signal: (pid, name) => calls.push(pid, name) });
  assert.deepEqual(await adapter.fire(terminal, async () => { calls.push('recheck'); }), { ok: true });
  assert.deepEqual(calls, ['recheck', 123, 'SIGTERM']);

  calls = [];
  await assert.rejects(adapter.fire(terminal, async () => { throw new Error('busy now'); }), /busy now/);
  await assert.rejects(adapter.fire({ ...terminal, kind: 'bg' }, async () => {}), /terminal sessions/);
  await assert.rejects(adapter.fire({ ...terminal, status: 'busy' }, async () => {}), /working/);
  assert.deepEqual(calls, []);

  const stays = fixture({ pollMs: 1, exitMs: 20, signal() {} });
  await assert.rejects(stays.adapter.fire(terminal, async () => {}), e => e.status === 504 && /still running/.test(e.message));
});

test('Fire signals a parked Claude, whatever its status says, and types nothing into its pane', async () => {
  const parked = { ...paneRecord, kind: 'interactive', status: 'busy', parkedJobId: 'job' };
  const signals = [];
  const { adapter, calls } = tmuxFixture({ pollMs: 1, alive: async () => !signals.length, signal: (pid, name) => signals.push(name) });
  assert.deepEqual(await adapter.fire(parked, async () => {}), { ok: true });
  assert.deepEqual(signals, ['SIGTERM']);
  assert.deepEqual(calls.filter(args => ['send-keys', 'paste-buffer'].includes(args[0])), []);
});

test('Clear types /clear only into an empty prompt, rechecks before Enter and wipes it again if that fails', async () => {
  const cleared = tmuxFixture();
  assert.deepEqual(await cleared.adapter.clear(paneRecord, async () => { cleared.calls.push(['recheck']); }), { ok: true });
  assert.deepEqual(cleared.calls.map(args => args[0]), ['display-message', 'copy-mode', 'load-buffer', 'paste-buffer', 'recheck', 'send-keys']);
  assert.equal(cleared.calls[2].at(-1), '/clear');
  assert.deepEqual(cleared.calls.at(-1).slice(-1), ['Enter']);

  const draft = tmuxFixture({ typed: 'half a thought' });
  await assert.rejects(draft.adapter.clear(paneRecord, async () => {}), /draft/);
  assert.equal(draft.calls.some(args => args[0] === 'paste-buffer'), false);

  await assert.rejects(tmuxFixture().adapter.clear({ ...paneRecord, status: 'busy' }, async () => {}), /working/);
  await assert.rejects(tmuxFixture().adapter.clear({ ...paneRecord, parkedJobId: 'job' }, async () => {}), /parked/);
  await assert.rejects(tmuxFixture().adapter.clear({ ...record, status: 'idle' }, async () => {}), /inside tmux/);

  const changed = tmuxFixture();
  await assert.rejects(changed.adapter.clear(paneRecord, async () => { throw new Error('busy now'); }), /busy now/);
  assert.equal(changed.calls.filter(args => args.at(-1) === 'BSpace').length, 1);
  assert.equal(changed.calls.at(-1).filter(key => key === 'BSpace').length, '/clear'.length);
  assert.equal(changed.calls.some(args => args.at(-1) === 'Enter'), false);
});

test('Claude adapter clears only a quiet session and answers with the new id once it is listed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aicontrol-claude-clear-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, `${record.pid}.json`), register = extra => writeFile(path, JSON.stringify({ ...record, cwd: '/work/project', status: 'idle', statusUpdatedAt: Date.now() - 60_000, ...extra }));
  await register();
  const fresh = '99999999-2222-3333-4444-555555555555';
  let swap = async () => {};
  const adapter = new ClaudeAdapter(new RequestStore(), '/unused.sock', { sessionsDir: dir, projectsDir: dir, alive: async () => true, messaging: {
    available: async () => 'tmux', commands: async () => [], stop() {},
    clear: async (live, recheck) => { await recheck(); await swap(); return { ok: true }; },
  } });
  adapter.clearMs = 60; adapter.clearPollMs = 1;
  await adapter.refresh();
  assert.equal(adapter.list()[0].messaging.clear, true);

  await register({ status: 'busy' });
  await assert.rejects(adapter.clear(record.sessionId), /working/);
  await register();
  await assert.rejects(adapter.clear(record.sessionId), e => e.status === 504 && /Check its terminal/.test(e.message));

  swap = () => register({ sessionId: fresh });
  assert.deepEqual(await adapter.clear(record.sessionId), { ok: true, id: `claude:${fresh}` });

  await register({ sessionId: record.sessionId, parkedJobId: 'job' });
  await adapter.refresh();
  assert.equal(adapter.list()[0].messaging.clear, false);
});

test('Claude adapter fires only a session that is quiet: idle a while, no subagent, no command running', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aicontrol-claude-fire-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, `${record.pid}.json`), register = extra => writeFile(path, JSON.stringify({ ...record, cwd: '/work/project', status: 'idle', statusUpdatedAt: Date.now() - 60_000, ...extra }));
  await register();
  let running = [];
  const fired = [];
  const adapter = new ClaudeAdapter(new RequestStore(), '/unused.sock', { sessionsDir: dir, projectsDir: dir, alive: async () => true, messaging: {
    available: async () => 'tmux', commands: async () => running, stop() {},
    fire: async (live, recheck) => { await recheck(); fired.push(live.pid); return { ok: true }; },
  } });
  await adapter.refresh();
  assert.equal(adapter.list()[0].messaging.fire, true);

  running = ['npm run dev'];
  await assert.rejects(adapter.fire(record.sessionId), /npm run dev/);
  running = [];
  await register({ status: 'busy' });
  await assert.rejects(adapter.fire(record.sessionId), /working/);
  await register({ statusUpdatedAt: Date.now() });
  await assert.rejects(adapter.fire(record.sessionId), /just finished/);
  await register();
  adapter.hooks.set(record.sessionId, { status: 'idle', compacting: 'auto', updatedAt: 0 });
  await assert.rejects(adapter.fire(record.sessionId), /working/);
  adapter.hooks.delete(record.sessionId);

  const subagents = join(dir, '-work-project', record.sessionId, 'subagents');
  await mkdir(subagents, { recursive: true });
  await writeFile(join(subagents, 'agent-abc123.jsonl'), '{"type":"user","message":{"role":"user","content":"Look around"}}\n');
  await assert.rejects(adapter.fire(record.sessionId), /subagent/);
  await rm(subagents, { recursive: true });

  assert.deepEqual(await adapter.fire(record.sessionId), { ok: true });
  assert.deepEqual(fired, [record.pid]);

  // A parked session's status stops changing, so it's stale; only what it still runs counts.
  fired.length = 0;
  await register({ status: 'busy', parkedJobId: 'job' });
  adapter.hooks.set(record.sessionId, { status: 'working', updatedAt: 0 });
  running = ['npm run dev'];
  await assert.rejects(adapter.fire(record.sessionId), /npm run dev/);
  running = [];
  assert.deepEqual(await adapter.fire(record.sessionId), { ok: true });
  assert.deepEqual(fired, [record.pid]);
});

test('force firing a Claude session checks its identity and escalates if SIGTERM does not stop it', async () => {
  const calls = [];
  let alive = true;
  const { adapter } = fixture({ alive: async () => alive, exitMs: 1, pollMs: 1, signal: (pid, name) => { calls.push([pid, name]); if (name === 'SIGKILL') alive = false; } });
  assert.deepEqual(await adapter.forceFire({ ...paneRecord, kind: 'interactive', status: 'shell' }, async () => { calls.push('recheck'); }), { ok: true });
  assert.deepEqual(calls, ['recheck', [record.pid, 'SIGTERM'], 'recheck', [record.pid, 'SIGKILL']]);
  calls.length = 0; alive = true;
  await assert.rejects(adapter.forceFire({ ...paneRecord, kind: 'interactive' }, async () => { throw new Error('changed'); }), /changed/);
  assert.deepEqual(calls, []);
  let checks = 0;
  await assert.rejects(adapter.forceFire({ ...paneRecord, kind: 'interactive' }, async () => { if (++checks === 2) throw new Error('changed'); }), /changed/);
  assert.deepEqual(calls, [[record.pid, 'SIGTERM']]);
});

test('force firing bypasses a shell block but still checks the live registration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aicontrol-claude-force-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, `${record.pid}.json`);
  await writeFile(path, JSON.stringify({ ...record, cwd: '/work/project', kind: 'interactive', status: 'shell' }));
  let fired = 0;
  const adapter = new ClaudeAdapter(new RequestStore(), '/unused.sock', { sessionsDir: dir, projectsDir: dir, alive: async () => true, messaging: {
    available: async () => 'tmux', stop() {}, forceFire: async (live, recheck) => { await recheck(); fired++; return { ok: true }; },
  } });
  await adapter.refresh();
  await assert.rejects(adapter.fire(record.sessionId), e => e.code === 'force_available' && /Background shells/.test(e.message));
  assert.deepEqual(await adapter.fire(record.sessionId, { force: true }), { ok: true });
  // A dialog AI Control can't see (Claude outside tmux, after an API error) can only be closed.
  await writeFile(path, JSON.stringify({ ...record, cwd: '/work/project', kind: 'interactive', status: 'waiting', waitingFor: 'dialog open' }));
  await adapter.refresh();
  await assert.rejects(adapter.fire(record.sessionId), e => e.code === 'force_available' && /dialog/.test(e.message));
  await writeFile(path, JSON.stringify({ ...record, sessionId: 'different' }));
  await assert.rejects(adapter.fire(record.sessionId, { force: true }), /changed/);
  assert.equal(fired, 1);
});

const worktreeDialog = ['● Agent finished', '────────────────', ' Tool use', ' │ Creates an isolated worktree', '╌╌╌╌╌╌╌╌╌╌', ' Entering worktree(/work/.worktrees/fix)', '╌╌╌╌╌╌╌╌╌╌',
  ' │ permission-root relocation to "/work/.worktrees/fix" — a model-supplied worktree outside .claude/worktrees/', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel · Tab to amend'].join('\n');

test('a numbered dialog on Claude’s screen reads as its question, details and options', async () => {
  assert.deepEqual(terminalDialog(worktreeDialog), { question: 'Do you want to proceed?', options: ['Yes', 'No'],
    details: 'Tool use\nCreates an isolated worktree\nEntering worktree(/work/.worktrees/fix)\npermission-root relocation to "/work/.worktrees/fix" — a model-supplied worktree outside .claude/worktrees/' });
  // A long option wraps onto an indented row.
  assert.deepEqual(terminalDialog(['────────', ' Bash command', '   npm test', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, and don’t ask again for npm test commands in', '      /work/project', '   3. No, and tell Claude what to do differently (esc)', '', ' Esc to cancel'].join('\n')).options,
    ['Yes', 'Yes, and don’t ask again for npm test commands in /work/project', 'No, and tell Claude what to do differently (esc)']);
  // /model's confirmation has no Esc footer; its options end the screen.
  assert.deepEqual(terminalDialog(['› Message from @agent', '▔▔▔▔▔▔▔▔▔▔', '   Switch model?', '   Your next response will be slower', '', '   This conversation is cached for the current model.', '', '   ❯ 1. Yes, switch to Opus', '     2. No, go back', ''].join('\n')),
    { question: 'This conversation is cached for the current model.', details: 'Switch model?\nYour next response will be slower', options: ['Yes, switch to Opus', 'No, go back'] });
  const countdown = s => terminalDialog(['────────', ' Bash command', '   grep x', ' ⚠ Claude Code will automatically block this request in ' + s + ', to avoid holding', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel'].join('\n'));
  assert.deepEqual(countdown('0:40'), countdown('0:39'));
  assert.equal(countdown('0:40').details, 'Bash command\ngrep x\n⚠ Claude Code will automatically block this request, to avoid holding');
  const resume = sel => ['▔▔▔▔▔▔▔▔', '  Resume session (' + (sel + 1) + ' of 50)', '', '  ⌕ type to search', '    tankGame', '',
    ...['Triangle budgets', 'Wind shadows', 'Roof intersections'].flatMap((title, i) => [(i === sel ? '  ❯ ' : i === 2 ? '  ↓ ' : '    ') + title, '    ' + (i + 2) + ' minutes ago · main · 3MB', '']),
    '  Space to preview · Enter to resume · ctrl+a to show all projects', '  ctrl+r to rename · Esc to close'].join('\n');
  assert.deepEqual(terminalDialog(resume(0)), { question: 'Resume session (1 of 50)', details: '', selected: 0,
    options: ['Triangle budgets · 2 minutes ago · main · 3MB', 'Wind shadows · 3 minutes ago · main · 3MB', 'Roof intersections · 4 minutes ago · main · 3MB'] });
  // The picker takes arrow keys: the ❯ moves onto the chosen session before Enter.
  let sel = 0; const keys = [];
  const messaging = new ClaudeMessaging({ alive: async () => true, pollMs: 1, settleMs: 50, tmux: async ([command, , , ...rest]) => { if (command === 'send-keys') { keys.push(...rest); for (const key of rest) sel += key === 'Down' ? 1 : key === 'Up' ? -1 : 0; } return ''; } });
  messaging.dialog = async () => ({ ...terminalDialog(resume(sel)), pane: '%1' });
  assert.deepEqual(await messaging.choose(record, await messaging.dialog(), 3), { ok: true });
  assert.deepEqual(keys, ['Down', 'Down', 'Enter']);
  // A menu without numbers (switching accounts) takes arrow keys too; its title is the question.
  const org = sel => ['∷ This session belongs to another account, so nothing was sent.', '', '▔▔▔▔▔▔▔▔▔▔', '  This session belongs to another organization', '', '  Started as    a@example.com', '  Logged in as  a@example.com (Org)', '',
    ...['Exit Claude Code', 'Change login', 'Copy to a@example.com (Org) and continue'].map((label, i) => (i === sel ? '  ❯ ' : '    ') + label), '', '', '  Enter to confirm · Esc to exit'].join('\n');
  assert.deepEqual(terminalDialog(org(0)), { question: 'This session belongs to another organization', details: 'Started as    a@example.com\nLogged in as  a@example.com (Org)', selected: 0,
    options: ['Exit Claude Code', 'Change login', 'Copy to a@example.com (Org) and continue'] });
  sel = 0; keys.length = 0; messaging.dialog = async () => ({ ...terminalDialog(org(sel)), pane: '%1' });
  assert.deepEqual(await messaging.choose(record, await messaging.dialog(), 3), { ok: true });
  assert.deepEqual(keys, ['Down', 'Down', 'Enter']);
  // Claude's numbered trust question has the same footer and still answers with its number key.
  assert.equal(terminalDialog(['────────', ' Do you trust the files in this folder?', '', ' ❯ 1. Yes, proceed', '   2. No, exit', '', ' Enter to confirm · Esc to exit'].join('\n')).selected, undefined);
  for (const screen of ['────\n❯ \n────', 'Steps:\n1. Build\n2. Test', '────────\n  Pick\n  ❯ Only\n  Enter to confirm', 'Pick one\n❯ 1. Yes\n  3. No\nEsc to cancel', '────────\n❯ 1. Only\nEsc to cancel']) assert.equal(terminalDialog(screen), null);
});

test('a dialog Claude draws without a hook is offered from its tmux pane and answered with its number key', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aicontrol-claude-dialog-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'sessions'));
  await writeFile(join(dir, 'sessions', `${record.pid}.json`), JSON.stringify({ ...paneRecord, cwd: '/work/project', status: 'busy' }));
  let screen = worktreeDialog;
  const keys = [], { adapter: messaging } = tmuxFixture({ tmux: async args => {
    if (args[0] === 'send-keys') { keys.push(args.at(-1)); screen = '────\n❯ \n────'; }
    return args[0] === 'display-message' ? '100\n' : args[0] === 'capture-pane' ? screen : '';
  } });
  const store = new RequestStore(), adapter = new ClaudeAdapter(store, '/unused.sock', { sessionsDir: join(dir, 'sessions'), alive: async () => true, messaging });
  await adapter.refresh();
  assert.equal(store.list().length, 0, 'a working session’s screen is not read');
  adapter.hooks.set(record.sessionId, { status: 'permission', updatedAt: Date.now() });
  await adapter.refresh(); await adapter.refresh();
  const [request, ...more] = store.list();
  assert.equal(more.length, 0);
  assert.equal(request.title, 'Do you want to proceed?');
  assert.deepEqual(request.actions, [{ value: '1', label: 'Yes', primary: true }, { value: '2', label: 'No' }]);
  await store.respond(request.id, { decision: '1' });
  assert.deepEqual(keys, ['1']);
  await adapter.refresh();
  assert.equal(store.list().length, 0);
  // A dialog that changed since it was offered gets no key.
  screen = worktreeDialog.replaceAll('fix', 'other');
  await adapter.refresh();
  screen = worktreeDialog.replaceAll('fix', 'third');
  await assert.rejects(store.respond(store.list()[0].id, { decision: '1' }), e => e.status === 409);
  assert.deepEqual(keys, ['1']);
  // A hook request for the session takes over from the screen.
  await adapter.refresh();
  assert.equal(store.list()[0].title, 'Do you want to proceed?');
  store.add({ sessionId: `claude:${record.sessionId}`, provider: 'claude', kind: 'permission', title: 'Allow Bash?', actions: [{ value: 'accept' }] }, () => {}, 'hook');
  await adapter.refresh();
  assert.deepEqual(store.list().map(r => r.title), ['Allow Bash?']);
});
