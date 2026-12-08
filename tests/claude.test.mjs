import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ClaudeAdapter } from '../server/claude.mjs';
import { RequestStore } from '../server/requests.mjs';

class HookSocket extends EventEmitter {
  output = []; destroyed = false;
  setTimeout() {}
  write(data, callback) { this.output.push(JSON.parse(data)); callback?.(); }
  end(data) { if (data) this.write(data); this.destroy(); }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('close'); } }
}

test('Claude request lifecycle routes answers and removes cancelled prompts', async t => {
  const store = new RequestStore();
  const adapter = new ClaudeAdapter(store, '/unused.sock', { sessionsDir: '/does-not-exist', alive: async () => true });
  const socket = new HookSocket(); t.after(() => socket.destroy()); adapter.accept(socket);
  socket.emit('data', Buffer.from(JSON.stringify({ pid: 1, event: { session_id: 'test-session', cwd: '/work/project', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test' } } }) + '\n'));
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].sessionId, 'claude:test-session');
  await store.respond(store.list()[0].id, { decision: 'decline' });
  assert.equal(socket.output[0].hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(store.list().length, 0);
  const cancelled = new HookSocket(); t.after(() => cancelled.destroy()); adapter.accept(cancelled);
  cancelled.emit('data', Buffer.from(JSON.stringify({ pid: 1, event: { session_id: 'test-session', cwd: '/work/project', hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Where?', options: [{ label: 'Here' }] }] } } }) + '\n'));
  const id = store.list()[0].id;
  cancelled.destroy();
  await assert.rejects(store.respond(id, { answers: { 0: ['Here'] } }), e => e.status === 409);
});

test('malformed hook messages never create an actionable request', () => {
  const adapter = new ClaudeAdapter(new RequestStore(), '/unused.sock');
  const socket = new HookSocket(); adapter.accept(socket);
  socket.emit('data', Buffer.from('{"event":{"tool_name":"Bash"}}\n'));
  assert.equal(adapter.store.list().length, 0);
  assert.deepEqual(socket.output, [{}]);
});

test('a session that just started is idle until it gets a prompt, and compacting keeps its state', () => {
  const adapter = new ClaudeAdapter(new RequestStore(), '/unused.sock');
  const send = (hook_event_name, extra = {}) => { const socket = new HookSocket(); adapter.accept(socket); socket.emit('data', Buffer.from(JSON.stringify({ pid: 1, event: { session_id: 'fresh', cwd: '/w', hook_event_name, ...extra } }) + '\n')); };
  send('SessionStart', { source: 'startup' }); assert.equal(adapter.hooks.get('fresh').status, 'idle');
  send('UserPromptSubmit'); send('SessionStart', { source: 'compact' }); assert.equal(adapter.hooks.get('fresh').status, 'working');
  send('SessionStart', { source: 'clear' }); assert.equal(adapter.hooks.get('fresh').status, 'idle');
});

test('compacting shows as working until the summary is in, then /compact waits at the prompt and auto-compact carries on', () => {
  const adapter = new ClaudeAdapter(new RequestStore(), '/unused.sock');
  const send = (hook_event_name, extra = {}) => { const socket = new HookSocket(); adapter.accept(socket); socket.emit('data', Buffer.from(JSON.stringify({ pid: 1, event: { session_id: 'squeeze', cwd: '/w', hook_event_name, ...extra } }) + '\n')); };
  const now = () => [adapter.hooks.get('squeeze').status, adapter.hooks.get('squeeze').compacting];
  send('Stop'); send('PreCompact', { trigger: 'manual' }); assert.deepEqual(now(), ['working', 'manual']);
  send('SessionStart', { source: 'compact' }); assert.deepEqual(now(), ['idle', undefined]);
  send('UserPromptSubmit'); send('PreCompact', { trigger: 'auto' }); assert.deepEqual(now(), ['working', 'auto']);
  send('SessionStart', { source: 'compact' }); assert.deepEqual(now(), ['working', undefined]);
});

test('a Claude tool call that ran codex exec into its image limit reports when the limit resets', () => {
  const seen = [], adapter = new ClaudeAdapter(new RequestStore(), '/unused.sock', { onCodexImageLimit: at => seen.push(at) });
  const send = tool_response => { const socket = new HookSocket(); adapter.accept(socket); socket.emit('data', Buffer.from(JSON.stringify({ pid: 1, event: { session_id: 'images', cwd: '/w', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'codex exec' }, tool_response } }) + '\n')); };
  send({ stdout: 'done', stderr: "2026-12-07T23:31:56.905783Z ERROR codex_core::tools::router: error=image generation failed: http 429 Too Many Requests: Some(\"{\\\"error\\\":{\\\"type\\\":\\\"usage_limit_reached\\\",\\\"message\\\":\\\"The usage limit has been reached\\\",\\\"plan_type\\\":\\\"self_serve_business_prolite\\\",\\\"resets_at\\\":1796743169,\\\"eligible_promo\\\":null,\\\"limit_window_minutes\\\":1440,\\\"resets_in_seconds\\\":56853}}\")" });
  send({ stdout: 'usage_limit_reached is mentioned here', stderr: '' });
  assert.deepEqual(seen, [1796743169000]);
});

test('a parallel tool completing does not clear unrelated Claude permissions', async t => {
  const store = new RequestStore();
  const adapter = new ClaudeAdapter(store, '/unused.sock', { sessionsDir: '/does-not-exist', alive: async () => true });
  const send = (hook_event_name, command) => {
    const socket = new HookSocket(); t.after(() => socket.destroy()); adapter.accept(socket);
    socket.emit('data', Buffer.from(JSON.stringify({ pid: 1, event: { session_id: 'parallel', cwd: '/work/project', hook_event_name, tool_name: 'Bash', tool_input: { command } } }) + '\n'));
    return socket;
  };
  send('PermissionRequest', 'npm test');
  send('PermissionRequest', 'npm run build');
  assert.equal(store.list().length, 2);
  send('PostToolUse', 'npm test');
  assert.equal(store.list().length, 1);
  assert.match(store.list()[0].details, /npm run build/);
  await store.respond(store.list()[0].id, { decision: 'accept' });
  assert.equal(store.list().length, 0);
});

test('a question answered in the terminal disappears here even though its input gained answers', t => {
  const store = new RequestStore();
  const adapter = new ClaudeAdapter(store, '/unused.sock', { sessionsDir: '/does-not-exist', alive: async () => true });
  const questions = [{ question: 'Where?', options: [{ label: 'Here' }] }];
  const send = (hook_event_name, tool_input) => {
    const socket = new HookSocket(); t.after(() => socket.destroy()); adapter.accept(socket);
    socket.emit('data', Buffer.from(JSON.stringify({ pid: 1, event: { session_id: 'race', cwd: '/w', hook_event_name, tool_name: 'AskUserQuestion', tool_input } }) + '\n'));
    return socket;
  };
  const waiting = send('PermissionRequest', { questions });
  assert.equal(store.list()[0].kind, 'question');
  send('PostToolUse', { questions, answers: { 'Where?': 'Here' } });
  assert.equal(store.list().length, 0);
  assert.deepEqual(waiting.output, [{}]);
});

test('a hang-up is a closed window, unless the tmux server it ran in went down with it', () => {
  const adapter = new ClaudeAdapter(new RequestStore(), '/unused.sock', { sessionsDir: '/does-not-exist' });
  const servers = new Set([10]);
  adapter.running = pid => servers.has(pid);
  adapter.ended('plain', 'other', '', 0);
  adapter.ended('window', 'other', '/tmp/tmux-1000/default,10,0', 0);
  adapter.ended('server', 'other', '/tmp/tmux-1000/default,20,0', 0);
  adapter.ended('exit', 'prompt_input_exit', '/tmp/tmux-1000/default,20,0', 0);
  assert.deepEqual(['plain', 'window', 'server', 'exit', 'unknown'].map(id => adapter.ending(id, 1000)), ['closed', '', '', 'prompt_input_exit', '']);
  assert.deepEqual(['window', 'server'].map(id => adapter.ending(id, 5000)), ['closed', 'other']);
});
