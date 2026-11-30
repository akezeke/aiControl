import test from 'node:test';
import assert from 'node:assert/strict';
import { placeShots, historyEntries } from '../client/history-shots.js';

const message = (id, timestamp) => ({ id, timestamp });
const shot = (id, at, tool = true) => ({ id, at, tool });

test('a pinned task and a long run of tools share the screen, with attachments and replies in order', () => {
  const task = message('task', 1), reply = message('reply', 120);
  const calls = Array.from({ length: 100 }, (_, i) => ({ id: 'call' + i, timestamp: i + 10, tool: true }));
  const entries = historyEntries([task, ...calls, reply], [shot('preview', 107)], []);
  assert.deepEqual(entries, [task, calls.slice(0, 98), { shots: [shot('preview', 107)], user: false }, calls[98], calls[99], reply]);
  calls[99].poll = true;
  assert.deepEqual(historyEntries(calls.slice(98), [], []), [calls.slice(98)]);
});

test('screenshots sit where they were taken, a run shares a strip per side, and older ones wait for older messages', () => {
  const run = [message('t1', 30), message('t2', 31), message('t3', 32)];
  const items = [message('a', 10), run, message('b', 50)];
  const placed = placeShots(items, [shot('early', 5), shot('s1', 35), shot('s2', 36), shot('pasted', 37, false), shot('late', 60), shot('undated', null)]);
  assert.deepEqual(placed.map(item => item.shots ? item.shots.map(image => image.id) : Array.isArray(item) ? 'run' : item.id),
    ['a', 'run', ['s1', 's2'], ['pasted'], 'b', ['late', 'undated']]);
  assert.equal(placed[3].user, true);
  assert.deepEqual(placeShots([], [shot('only', 5)]).map(item => item.shots.length), [1]);
});
