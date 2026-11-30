import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir, symlink, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeMeta, claudeMessages, codexMessage, messageLimit, TranscriptReader, claudeTitles, claudeSessionTitle, lastQuestion } from '../server/messages.mjs';

const sessionId = '11111111-2222-3333-4444-555555555555';
const row = (id, type, content, extra = {}) => JSON.stringify({ uuid: id, sessionId, type, timestamp: '2026-10-25T12:00:00Z', message: { role: type, content }, ...extra });

test('recent Claude messages include visible text only, bounded to the limit', () => {
  const lines = Array.from({ length: messageLimit + 3 }, (_, i) => row(String(i), i % 2 ? 'assistant' : 'user', `Visible ${i}`));
  lines.push(row('tool', 'user', [{ type: 'tool_result', content: 'secret tool result' }]));
  lines.push(row('thought', 'assistant', [{ type: 'thinking', thinking: 'private thought' }]));
  lines.push(row('meta', 'user', 'internal context', { isMeta: true }));
  lines.push(row('subagent', 'assistant', 'another session', { isSidechain: true }));
  lines.push(row('foreign', 'assistant', 'another session', { sessionId: 'other' }));
  const messages = claudeMessages(lines, sessionId);
  assert.deepEqual(messages.map(m => m.text), Array.from({ length: messageLimit }, (_, i) => `Visible ${i + 3}`));
  assert.equal(codexMessage({ item: { type: 'reasoning', content: ['private'] } }), null);
  // Tool calls are one line each; their output never reaches the dashboard.
  assert.equal(JSON.stringify(codexMessage({ item: { type: 'commandExecution', id: 'c', aggregatedOutput: 'output' } })).includes('output'), false);
  assert.equal(codexMessage({ item: { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'Visible' }, { type: 'image', url: 'private' }] } }).text, '[image] Visible');
});

test('Claude harness rows are notices, not user prompts', () => {
  const messages = claudeMessages([
    row('typed', 'user', 'Fix it\n<pasted_content id="ab">log</pasted_content>', { origin: { kind: 'human' } }),
    row('done', 'user', '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent "Fix shadows" finished</summary>\n<result>Long report</result>\n</task-notification>', { origin: { kind: 'task-notification' } }),
    row('clear', 'user', '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'),
    row('out', 'user', '<local-command-stdout>Set model</local-command-stdout>'),
    row('summary', 'user', 'This session is being continued from a previous conversation…', { isCompactSummary: true }),
    row('stop', 'user', [{ type: 'text', text: '[Request interrupted by user]' }]),
  ], sessionId);
  assert.deepEqual(messages.map(m => [m.role, m.text]), [['user', 'Fix it\nlog'], ['notice', 'Agent "Fix shadows" finished'], ['user', '/model opus'], ['notice', 'Context compacted'], ['notice', 'Interrupted']]);
});

test('Claude messages sent mid-turn appear where the turn took them in', () => {
  const queued = (id, prompt, kind) => JSON.stringify({ uuid: id, sessionId, type: 'attachment', timestamp: '2026-10-25T12:00:00Z', attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind } } });
  const messages = claudeMessages([
    row('a', 'assistant', 'Shooting the phone view.'),
    queued('q1', 'what are you working on?', 'human'),
    queued('q2', [{ type: 'text', text: 'and the mug' }, { type: 'image', source: {} }], 'human'),
    queued('q3', '<task-notification>\n<summary>Command "a &amp;&amp; b &gt; c" completed</summary>\n</task-notification>', 'task-notification'),
    row('b', 'assistant', 'The screenshots.'),
  ], sessionId);
  assert.deepEqual(messages.map(m => [m.role, m.text]), [['assistant', 'Shooting the phone view.'], ['user', 'what are you working on?'], ['user', '[image] and the mug'], ['notice', 'Command "a && b > c" completed'], ['assistant', 'The screenshots.']]);
});

test('Claude titles prefer user names, then the latest generated title over a derived name', () => {
  const titles = claudeTitles([
    JSON.stringify({ type: 'ai-title', sessionId, aiTitle: 'Earlier title' }),
    JSON.stringify({ type: 'ai-title', sessionId: 'other', aiTitle: 'Foreign title' }),
    JSON.stringify({ type: 'ai-title', sessionId, aiTitle: '  Improve tank\ntextures  ' }),
    JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'My work' }),
  ], sessionId);
  const record = { name: 'tankgame-07', nameSource: 'derived' };
  assert.equal(claudeSessionTitle(record, titles), 'My work');
  const cleared = claudeTitles([JSON.stringify({ type: 'custom-title', sessionId, customTitle: '' })], sessionId, titles);
  assert.equal(claudeSessionTitle(record, cleared), 'Improve tank textures');
  assert.equal(claudeSessionTitle({ name: 'Personal title', nameSource: 'user' }, cleared), 'Personal title');
  assert.equal(claudeSessionTitle(record, {}), 'tankgame-07');
});

test('bounded history finds a title at the start and keeps later title updates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aicontrol-title-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, `${sessionId}.jsonl`), reader = new TranscriptReader(dir);
  const title = value => JSON.stringify({ type: 'ai-title', sessionId, aiTitle: value }) + '\n';
  const recent = Array.from({ length: 6 }, (_, i) => row(String(i), 'user', 'Message')).join('\n') + '\n';
  await writeFile(path, title('Original title') + JSON.stringify({ type: 'progress', data: 'x'.repeat(300000) }) + '\n' + recent);
  assert.equal((await reader.read(path, sessionId)).aiTitle, 'Original title');
  await appendFile(path, title('Updated title'));
  assert.equal((await reader.read(path, sessionId)).aiTitle, 'Updated title');
  await appendFile(path, JSON.stringify({ type: 'progress', data: 'x'.repeat(300000) }) + '\n' + recent);
  assert.equal((await reader.read(path, sessionId)).aiTitle, 'Updated title');
});

test('only dashboard-submitted Claude inbox messages are included when marked as metadata', () => {
  const lines = [row('sent', 'user', 'My dashboard message', { isMeta: true }), row('internal', 'user', 'Internal context', { isMeta: true })];
  assert.deepEqual(claudeMessages(lines, sessionId, new Set(['sent'])).map(message => message.text), ['My dashboard message']);
});

test('transcript reader handles partial lines, cache updates and rejects escaped paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aicontrol-messages-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const projects = join(dir, 'projects'); await mkdir(projects);
  const path = join(projects, `${sessionId}.jsonl`), reader = new TranscriptReader(projects);
  await writeFile(path, 'partial line\n' + row('one', 'user', 'Hello') + '\n');
  assert.deepEqual((await reader.read(path, sessionId)).messages.map(m => m.text), ['Hello']);
  await appendFile(path, row('two', 'assistant', [{ type: 'text', text: 'Reply' }]) + '\n');
  assert.deepEqual((await reader.read(path, sessionId)).messages.map(m => m.text), ['Hello', 'Reply']);
  const outside = join(dir, `${sessionId}.jsonl`); await writeFile(outside, row('private', 'user', 'outside'));
  assert.equal((await reader.read(outside, sessionId)).messagesState, 'unavailable');
  await rm(path); await symlink(outside, path);
  assert.equal((await reader.read(path, sessionId)).messagesState, 'unavailable');
  assert.equal((await reader.read(outside, '../../etc/passwd')).messagesState, 'unavailable');
});

test('transcript roots work through filesystem aliases without permitting symlink escapes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aicontrol-alias-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const projects = join(dir, 'projects'), alias = join(dir, 'alias');
  await mkdir(projects); await symlink(projects, alias);
  const file = join(alias, `${sessionId}.jsonl`), reader = new TranscriptReader(alias);
  await writeFile(file, row('one', 'user', 'Hello through an alias') + '\n');
  assert.deepEqual((await reader.read(file, sessionId)).messages.map(message => message.text), ['Hello through an alias']);
  const outside = join(dir, `${sessionId}.jsonl`);
  await writeFile(outside, row('private', 'user', 'outside') + '\n');
  await rm(file); await symlink(outside, file);
  assert.equal((await reader.read(file, sessionId)).messagesState, 'unavailable');
});

test('subagent transcripts include sidechain text and one line per tool call, and report activity', async () => {
  const { agentActivity } = await import('../server/messages.mjs');
  const sessionId = '11111111-2222-3333-4444-555555555555';
  const row = (uuid, type, content) => JSON.stringify({ uuid, type, sessionId, isSidechain: true, timestamp: '2026-10-27T09:00:00Z', message: { role: type, content } });
  const lines = [
    row('a', 'user', 'Fix the theme'),
    row('b', 'assistant', [{ type: 'text', text: 'Looking at the CSS.' }]),
    row('c', 'assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm   test\n--watch' } }]),
  ];
  assert.deepEqual(claudeMessages(lines, sessionId), []);
  const messages = claudeMessages(lines, sessionId, new Set(), { agent: true });
  assert.deepEqual(messages.map(m => [m.role, m.text, !!m.tool]), [['user', 'Fix the theme', false], ['assistant', 'Looking at the CSS.', false], ['assistant', 'Bash · npm test --watch', true]]);
  assert.equal(agentActivity(lines), 'tool');
  assert.equal(agentActivity([...lines, row('d', 'user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]), row('e', 'assistant', [{ type: 'text', text: 'Done.' }])]), 'reply');
});

test('Claude subagent handbacks show the full answer as a message', () => {
  const lines = [row('answer', 'assistant', [{ type: 'tool_use', id: 'handback', name: 'SubagentHandback', input: { message: 'Found the issue.\n\n**Fix:** update the parser.' } }], { isSidechain: true })];
  const messages = claudeMessages(lines, sessionId, new Set(), { agent: true });
  assert.deepEqual(messages.map(m => [m.role, m.text, !!m.tool]), [['assistant', 'Found the issue.\n\n**Fix:** update the parser.', false]]);
});

test('subagent thinking appears in block order without signatures or redacted content', () => {
  const lines = [row('mixed', 'assistant', [
    { type: 'thinking', thinking: 'Check the shadow bounds first.', signature: 'opaque-signature' },
    { type: 'text', text: 'Inspecting the bounds.' },
    { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/work/src/shadows.ts' } },
    { type: 'thinking', thinking: 'The bounds look correct.\n\nCheck the light direction next.' },
    { type: 'redacted_thinking', data: 'opaque-data' },
    { type: 'thinking', thinking: '  ' },
    { type: 'thinking', thinking: null },
    { type: 'tool_use', id: 'search', name: 'Grep', input: { pattern: 'lightDirection' } },
  ], { isSidechain: true })];
  const messages = claudeMessages(lines, sessionId, new Set(), { agent: true });
  assert.deepEqual(messages.map(m => [m.role, m.text, !!m.tool]), [
    ['thinking', 'Check the shadow bounds first.', false],
    ['assistant', 'Inspecting the bounds.', false],
    ['assistant', 'Read · src/shadows.ts', true],
    ['thinking', 'The bounds look correct.\n\nCheck the light direction next.', false],
    ['assistant', 'Grep · lightDirection', true],
  ]);
  assert.equal(new Set(messages.map(m => m.id)).size, messages.length);
  assert.doesNotMatch(JSON.stringify(messages), /opaque-/);
});

test('main-session progress updates stored as thinking show as assistant text', () => {
  const lines = [
    row('reply', 'assistant', [{ type: 'text', text: 'Launching it now:' }], { message: { id: 'msg-a', role: 'assistant', content: [{ type: 'text', text: 'Launching it now:' }] } }),
    row('update', 'assistant', [{ type: 'thinking', thinking: 'A worker is on the twigs.\n\n', signature: 'opaque-signature' }], { thinkingDisplay: 'updates', message: { id: 'msg-b', role: 'assistant', content: [{ type: 'thinking', thinking: 'A worker is on the twigs.\n\n', signature: 'opaque-signature' }] } }),
    row('omitted', 'assistant', [{ type: 'thinking', thinking: 'raw reasoning' }], { thinkingDisplay: 'omitted' }),
    row('legacy', 'assistant', [{ type: 'thinking', thinking: 'raw reasoning' }]),
  ];
  assert.deepEqual(claudeMessages(lines, sessionId).map(m => [m.role, m.text]), [['assistant', 'Launching it now:'], ['assistant', 'A worker is on the twigs.\n\n']]);
});

test('subagent thinking survives transcript caching and older history reads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aicontrol-thinking-')); t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, sessionId, 'subagents'); await mkdir(dir, { recursive: true });
  const path = join(dir, 'agent-abc123.jsonl'), reader = new TranscriptReader(root);
  const thought = (id, text) => row(id, 'assistant', [{ type: 'thinking', thinking: text }], { isSidechain: true });
  await writeFile(path, [row('task', 'user', 'Fix shadows', { isSidechain: true }), ...Array.from({ length: 35 }, (_, i) => thought(`thought-${i}`, `Inspect step ${i}`))].join('\n') + '\n');
  const recent = await reader.read(path, sessionId, 'abc123');
  assert.equal(recent.messages.length, 30);
  assert.equal(recent.messages[0].text, 'Fix shadows');
  assert.equal(recent.messages.at(-1).role, 'thinking');
  assert.equal(recent.messages.at(-1).text, 'Inspect step 34');
  assert.equal(recent.historyMore, true);
  assert.deepEqual((await reader.read(path, sessionId, 'abc123')).messages, recent.messages);
  const older = await reader.read(path, sessionId, 'abc123', 80);
  assert.equal(older.messages.length, 36);
  assert.equal(older.more, false);
  await appendFile(path, thought('new', 'Check the final result.') + '\n');
  assert.equal((await reader.read(path, sessionId, 'abc123')).messages.at(-1).text, 'Check the final result.');
});

test('older pages read past inline screenshots, however long, and say when there is no more', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aicontrol-older-')); t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, `${sessionId}.jsonl`), reader = new TranscriptReader(root), shot = 'iVBORw0KGgo'.repeat(300_000);
  const lines = Array.from({ length: 12 }, (_, i) => [row(`prompt-${i}`, 'user', `Prompt ä${i}`), row(`shot-${i}`, 'user', [{ type: 'tool_result', tool_use_id: `t${i}`, content: [{ type: 'image', source: { type: 'base64', data: shot } }] }])]).flat();
  await writeFile(path, lines.join('\n') + '\n');
  const live = await reader.read(path, sessionId);
  assert.ok(live.historyMore && live.messages.length < 12);
  const older = await reader.read(path, sessionId, undefined, 80);
  assert.deepEqual(older.messages.map(message => message.text), Array.from({ length: 12 }, (_, i) => `Prompt ä${i}`));
  assert.equal(older.more, false);
  const page = await reader.read(path, sessionId, undefined, 5);
  assert.deepEqual(page.messages.map(message => message.id), ['prompt-7', 'prompt-8', 'prompt-9', 'prompt-10', 'prompt-11']);
  assert.equal(page.more, true);
});

test('a main session thinks once its model has been quiet a while', async () => {
  const { claudeStep, claudeActivity } = await import('../server/messages.mjs');
  const row = (type, content, extra = {}) => JSON.stringify({ type, message: { role: type, content }, ...extra });
  const prompt = row('user', 'Fix it'), tool = row('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]);
  assert.equal(claudeStep([prompt]), 'model');
  assert.equal(claudeStep([prompt, tool]), 'tool');
  assert.equal(claudeStep([prompt, tool, row('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }])]), 'model');
  assert.equal(claudeStep([prompt, row('assistant', [{ type: 'thinking', thinking: '…' }])]), 'model');
  assert.equal(claudeStep([prompt, row('assistant', [{ type: 'text', text: 'Done.' }]), row('user', 'caveat', { isMeta: true }), '{"type":"assis']), 'reply');
  assert.equal(claudeActivity('working', 'model', 0, 9000), 'thinking');
  assert.equal(claudeActivity('working', 'model', 0, 3000), '');
  assert.equal(claudeActivity('working', 'tool', 0, 60000), '');
  assert.equal(claudeActivity('idle', 'model', 0, 60000), '');
});

test('workflow workers show their task without the harness preface, and tool calls by description', async t => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const sessionId = '11111111-2222-3333-4444-555555555555';
  const root = await mkdtemp(join(tmpdir(), 'aicontrol-agent-')); t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'project', sessionId, 'subagents', 'workflows', 'wf_1');
  await mkdir(dir, { recursive: true });
  const row = (uuid, type, content) => JSON.stringify({ uuid, type, sessionId, isSidechain: true, timestamp: '2026-10-27T09:00:00Z', message: { role: type, content } });
  const task = '[Workflow harness — computed task] Preface that is not the task:\n  Fix the roof.\n    - keep indents';
  const lines = [row('task', 'user', task), ...Array.from({ length: 40 }, (_, i) => row(`t${i}`, 'assistant', [{ type: 'tool_use', id: `x${i}`, name: 'Bash', input: { command: `make step-${i}`, description: `Step ${i}` } }]))];
  lines.push(row('edit', 'assistant', [{ type: 'tool_use', id: 'e', name: 'Edit', input: { file_path: '/home/u/repo/src/roof.ts' } }]));
  await writeFile(join(dir, 'agent-abc123.jsonl'), lines.join('\n') + '\n');
  const { messages } = await new TranscriptReader(root).read(join(dir, 'agent-abc123.jsonl'), sessionId, 'abc123');
  assert.equal(messages.length, 30);
  assert.equal(messages[0].text, 'Fix the roof.\n  - keep indents');
  assert.equal(messages.at(-2).text, 'Bash · Step 39');
  assert.equal(messages.at(-2).detail, 'make step-39');
  assert.equal(messages.at(-1).text, 'Edit · src/roof.ts');
  assert.equal(messages.at(-1).detail, '/home/u/repo/src/roof.ts');
});

test('a Claude Poll identifies dispatched REPL work and falls back to session events when its target is unknown', () => {
  const call = (name, id, input) => row(id, 'assistant', [{ type: 'tool_use', id, name, input }]);
  const result = (id, value) => row(id + '-result', 'user', [{ type: 'tool_result', tool_use_id: id, content: 'private output' }], { toolUseResult: value });
  const messages = claudeMessages([
    call('REPL', 'a', { code: 'await buildPreview()', description: 'Build the preview' }),
    result('a', { evalId: 42, asyncDispatched: true }),
    call('Read', 'other', { file_path: '/project/config.json' }),
    call('Poll', 'b', {}), result('b', { remainingWakeCount: 0 }),
    call('REPL', 'c', { code: 'await checkImages()' }),
    result('c', { evalId: 43, asyncDispatched: false }),
    call('Poll', 'd', {}),
  ], sessionId);
  assert.match(messages[2].text, /Poll.*#42.*Build the preview/);
  assert.equal(messages[2].pollDone, true);
  assert.equal(messages[4].pollDone, undefined);
  assert.match(messages[3].text, /checkImages/);
  assert.equal(messages[4].text, 'Poll · Session events');
  assert.doesNotMatch(JSON.stringify(messages), /private output/);
});

test('expanding a tool returns its complete recorded arguments without adding them to snapshots', async () => {
  const { readToolInput } = await import('../server/messages.mjs');
  const { openCodeMessages } = await import('../server/opencode-data.mjs');
  const command = 'echo start\n' + 'long argument '.repeat(600) + '\necho finish';
  const input = { command, description: 'Run checks', timeout: 9000 };
  const [claude] = claudeMessages([row('call', 'assistant', [{ id: 'tool', type: 'tool_use', name: 'Bash', input }])], sessionId);
  const [opencode] = openCodeMessages([{ info: { role: 'assistant' }, parts: [{ id: 'open', type: 'tool', tool: 'bash', state: { input, output: 'private output' } }] }]);
  const codex = codexMessage({ type: 'dynamicToolCall', id: 'code', tool: 'exec', arguments: input, contentItems: ['private output'] });
  for (const tool of [claude, opencode, codex]) {
    assert.doesNotMatch(JSON.stringify(tool), /echo finish|private output/);
    assert.deepEqual(await readToolInput(tool.id, [tool]), { input });
  }
  const pages = [];
  const result = await readToolInput(claude.id, [], async limit => {
    pages.push(limit);
    return { messages: limit >= 160 ? [claude] : [], more: limit < 160 };
  }, 80);
  assert.deepEqual(pages, [80, 160]);
  assert.deepEqual(result, { input });
});

test('a main chat consisting of one prompt and tools retains the prompt when the tool window fills', () => {
  const lines = [row('request', 'user', 'Build the preview'), ...Array.from({ length: 250 }, (_, i) =>
    row('step' + i, 'assistant', [{ type: 'tool_use', id: 't' + i, name: 'Read', input: { path: 'file' + i } }]))];
  const live = claudeMessages(lines, sessionId);
  assert.equal(live[0].id, 'request');
  assert.equal(live.at(-1).id, 'step249:t249');
  assert.ok(live.length < lines.length);
});

test('Codex tool items, notices and failures become one-line entries', () => {
  const line = item => { const m = codexMessage({ item: { id: 'i', ...item } }); return m && [m.role, m.text, !!m.tool, !!m.failed]; };
  assert.deepEqual(line({ type: 'commandExecution', command: 'npm test', exitCode: 1, status: 'failed', aggregatedOutput: 'boom' }), ['assistant', 'Shell (exit 1) · npm test', true, true]);
  assert.deepEqual(line({ type: 'fileChange', status: 'completed', changes: [{ path: '/w/src/a.ts' }, { path: '/w/b.ts' }] }), ['assistant', 'Edit · src/a.ts, w/b.ts', true, false]);
  assert.deepEqual(line({ type: 'mcpToolCall', server: 'docs', tool: 'search', status: 'completed' }), ['assistant', 'docs/search', true, false]);
  assert.deepEqual(line({ type: 'webSearch', query: 'tmux paste' }), ['assistant', 'Search · tmux paste', true, false]);
  assert.deepEqual(line({ type: 'commandExecution', command: "/usr/bin/zsh -lc 'git log -1 --format='\\''%s'\\'''", exitCode: 0 }), ['assistant', "Shell · git log -1 --format='%s'", true, false]);
  assert.deepEqual(line({ type: 'contextCompaction' }), ['notice', 'Context compacted', false, false]);
  assert.deepEqual(line({ type: 'exitedReviewMode', review: 'Two bugs found.' }), ['assistant', 'Two bugs found.', false, false]);
  assert.equal(line({ type: 'reasoning', summary: ['x'] }), null);
});

test('confirmed Codex edits retain full paths without attributing shell or failed changes', () => {
  const item = { type: 'fileChange', id: 'edit', status: 'completed', changes: [{ path: '/work/repo/one/src/main.js' }, { path: '/work/repo/two/src/main.js' }] };
  const result = codexMessage({ item, completedAtMs: 1234 });
  assert.deepEqual(result.editPaths, ['/work/repo/one/src/main.js', '/work/repo/two/src/main.js']);
  assert.equal(result.timestamp, 1234);
  assert.equal(codexMessage({ ...item, status: 'failed' }).editPaths, undefined);
  assert.equal(codexMessage({ ...item, status: 'inProgress' }).editPaths, undefined);
  assert.equal(codexMessage({ type: 'commandExecution', id: 'shell', command: 'touch /work/repo/file', exitCode: 0 }).editPaths, undefined);
});

test('Claude records edit paths only after a successful file tool result', () => {
  const edit = (id, name, input) => row(id, 'assistant', [{ type: 'tool_use', id, name, input }]);
  const result = (id, is_error = false) => row(`result-${id}`, 'user', [{ type: 'tool_result', tool_use_id: id, is_error, content: 'done' }]);
  const messages = claudeMessages([
    edit('success', 'Edit', { file_path: '/work/repo/src/main.js' }), result('success'),
    edit('failed', 'Write', { file_path: '/work/repo/failed.js' }), result('failed', true),
    edit('pending', 'Edit', { file_path: '/work/repo/pending.js' }),
    edit('read', 'Read', { file_path: '/work/repo/read.js' }), result('read'),
    edit('notebook', 'NotebookEdit', { notebook_path: '/work/repo/book.ipynb' }), result('notebook'),
  ], sessionId);
  assert.deepEqual(messages.find(message => message.id.endsWith(':success')).editPaths, ['/work/repo/src/main.js']);
  assert.deepEqual(messages.find(message => message.id.endsWith(':notebook')).editPaths, ['/work/repo/book.ipynb']);
  for (const id of ['failed', 'pending', 'read']) assert.equal(messages.find(message => message.id.endsWith(`:${id}`)).editPaths, undefined, id);
});

test('main Claude sessions show tool lines, failed calls, API errors and harness notices', () => {
  const lines = [
    row('u1', 'user', 'Run the tests'),
    row('a1', 'assistant', [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test', description: 'Run tests' } }]),
    row('r1', 'user', [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'secret failure output' }]),
    row('e1', 'assistant', 'API Error: 529 overloaded', { isApiErrorMessage: true }),
    JSON.stringify({ type: 'system', subtype: 'informational', content: 'Usage limit reached · continuing at 3pm', level: 'notice', uuid: 's1', sessionId, timestamp: new Date().toISOString() }),
    JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 5000, uuid: 's2', sessionId }),
    row('u2', 'user', [{ type: 'image', source: {} }, { type: 'text', text: 'Look' }]),
  ];
  const messages = claudeMessages(lines, sessionId);
  assert.deepEqual(messages.map(m => [m.role, m.text, !!m.tool, !!m.failed, !!m.error]), [
    ['user', 'Run the tests', false, false, false],
    ['assistant', 'Bash · Run tests', true, true, false],
    ['notice', 'API Error: 529 overloaded', false, false, true],
    ['notice', 'Usage limit reached · continuing at 3pm', false, false, false],
    ['user', '[image] Look', false, false, false],
  ]);
  assert.equal(JSON.stringify(messages).includes('secret failure output'), false);
});

test('Claude session facts come from the newest transcript records', () => {
  const meta = claudeMeta([
    JSON.stringify({ type: 'user', sessionId, gitBranch: 'main', permissionMode: 'plan', message: { content: 'x' } }),
    JSON.stringify({ type: 'assistant', sessionId, effort: 'xhigh', message: { model: 'claude-opus-5-5', usage: { input_tokens: 2, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10, output_tokens: 5 }, content: [{ type: 'tool_use', name: 'TodoWrite', input: { todos: [{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }, { content: 'C', status: 'pending' }] } }] } }),
    JSON.stringify({ type: 'assistant', sessionId, message: { model: '<synthetic>', content: [] } }),
    JSON.stringify({ type: 'queue-operation', sessionId, operation: 'enqueue', content: 'first', timestamp: 't1' }),
    JSON.stringify({ type: 'queue-operation', sessionId, operation: 'enqueue', content: '<task-notification>x</task-notification>', timestamp: 't2' }),
    JSON.stringify({ type: 'queue-operation', sessionId, operation: 'enqueue', content: 'second', timestamp: 't3' }),
    JSON.stringify({ type: 'queue-operation', sessionId, operation: 'dequeue', timestamp: 't4' }),
  ], sessionId);
  assert.equal(meta.model, 'claude-opus-5-5');
  assert.equal(meta.effort, 'xhigh');
  assert.equal(meta.branch, 'main');
  assert.equal(meta.permissionMode, 'plan');
  assert.deepEqual(meta.context, { used: 1017 });
  assert.deepEqual(meta.plan.map(step => step.status), ['done', 'active', 'pending']);
  assert.deepEqual(meta.queuedMessages.map(entry => entry.text), ['second']);
  // Newer Claude Code records a mode change as its own line.
  assert.equal(claudeMeta([JSON.stringify({ type: 'permission-mode', permissionMode: 'auto', sessionId })], sessionId).permissionMode, 'auto');
});

test('a message removed with different tag attributes leaves the queue', () => {
  const op = (operation, content) => JSON.stringify({ type: 'queue-operation', sessionId, operation, content, timestamp: 't' });
  const meta = claudeMeta([
    op('enqueue', '<cross-session-message from="a" hop-chain="1,2" from-name="b">\nhi\n</cross-session-message>'),
    op('remove', '<cross-session-message from="a" from-name="b">\nhi\n</cross-session-message>'),
    op('enqueue', 'drop it then'),
    op('dequeue'),
  ], sessionId);
  assert.deepEqual(meta.queuedMessages, []);
});

test('a turn shows its latest tool call, not one from an earlier turn', async () => {
  const { turnTool } = await import('../server/messages.mjs');
  const tool = text => ({ role: 'assistant', text, tool: true }), prompt = { role: 'user', text: 'go' };
  assert.equal(turnTool([prompt, tool('Read · office/room.js'), { role: 'assistant', text: 'Now the types.' }, tool('Bash · Type-check after the route change')]), 'Bash · Type-check after the route change');
  assert.equal(turnTool([prompt, tool('Read · office/room.js'), { role: 'assistant', text: 'Hmm.' }]), 'Read · office/room.js');
  assert.equal(turnTool([tool('Bash · old'), prompt]), '');
  assert.equal(turnTool(), '');
});

test('a reply whose last line is a question is waiting on you', () => {
  const reply = text => [{ role: 'user', text: 'Fix the door' }, { role: 'assistant', text }];
  assert.equal(lastQuestion(reply('Fixed the hinge.\n\nShall I commit it?')), 'Shall I commit it?');
  assert.equal(lastQuestion(reply('Done.\n\n**Want me to push it too?**')), 'Want me to push it too?');
  assert.equal(lastQuestion(reply('Which one?\n```js\nconst a = b ? c : d;\n```')), 'Which one?');
  assert.equal(lastQuestion([...reply('Shall I commit it?'), { role: 'notice', text: 'Away summary' }]), 'Shall I commit it?');
  assert.equal(lastQuestion(reply('Why did it fail? The port was taken. Fixed.')), '');
  assert.equal(lastQuestion(reply('See https://example.com/?q=1')), '');
  assert.equal(lastQuestion(reply('Bumped it to v1.2. Does vite.config.mjs need it too?')), 'Does vite.config.mjs need it too?');
  assert.equal(lastQuestion([...reply('Shall I run the tests?'), { role: 'assistant', text: 'Bash · npm test', tool: true }]), '');
  assert.equal(lastQuestion([...reply('Shall I commit it?'), { role: 'user', text: 'yes' }]), '');
  assert.equal(lastQuestion([{ role: 'assistant', text: 'Is this cut off?', truncated: true }]), '');
  assert.equal(lastQuestion([]), '');
});
