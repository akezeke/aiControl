import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { root, dataDir, authFile, settingsFile, prepareData } from '../server/config.mjs';
import { configurePassword } from './password.mjs';
import { setup } from './setup.mjs';
import { installHooks } from './install-hooks.mjs';
import { processCommand } from '../server/processes.mjs';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const session = 'aiControl';
const local = process.argv.includes('--local');
function running() { try { execFileSync('tmux', ['has-session', '-t', `=${session}`], { stdio: 'ignore' }); return true; } catch { return false; } }
// What the server has written to the log since offset.
async function logSince(file, offset) {
  const handle = await open(file).catch(() => null);
  if (!handle) return '';
  try {
    const { size } = await handle.stat(), buffer = Buffer.alloc(Math.max(0, size - offset));
    await handle.read(buffer, 0, buffer.length, offset);
    return buffer.toString();
  } finally { await handle.close(); }
}

try {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); }
  catch { throw new Error(`tmux is required. ${process.platform === 'darwin' ? 'Install it with brew install tmux.' : 'Install tmux with your package manager.'}`); }
  if (running()) {
    const status = JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8').catch(() => '{}'));
    if (!status.pid || !status.url) throw new Error("The tmux session 'aiControl' exists, but no running server has reported ready. Use npm run attach to inspect it.");
    const cmd = await processCommand(status.pid);
    if (!cmd.includes(join(root, 'scripts/server.mjs'))) throw new Error("The tmux session 'aiControl' has stale server information. Inspect it with npm run attach.");
    console.log(`AI Control is already running: ${status.url}.\nAttach: npm run attach`);
    process.exit(0);
  }
  prepareData();
  if (!existsSync(settingsFile)) await setup();
  if (!existsSync(authFile)) await configurePassword();
  await installHooks();
  await unlink(join(dataDir, 'server.json')).catch(() => {});
  // An edit to the server or anything it imports restarts it, client modules it shares included (meeting.js,
  // leaderboard.js, …), as with the hub; the browser picks up other client edits on refresh. Not on WSL's /mnt/c: WSL
  // reports no file changes there and Node can't poll, so npm restart applies server edits.
  // Some Node 22 releases (22.14) take the argument after each --watch flag as its value and pass it to the server
  // if it looks like a flag: a bare --watch after --watch-preserve-output starts a second watcher. Before it, the server
  // only gets --watch-preserve-output, which does nothing without --watch (Node 24 passes it on anyway).
  const log = join(dataDir, 'server.log'), offset = existsSync(log) ? statSync(log).size : 0;
  const command = `${quote(process.execPath)} --watch --watch-preserve-output ${quote(join(root, 'scripts/server.mjs'))}${local ? ' --local' : ''} 2>&1 | tee -a ${quote(log)}`;
  execFileSync('tmux', ['new-session', '-d', '-s', session, '-c', root, '-e', `PATH=${process.env.PATH}`, command]);
  // On a slow disk (WSL's /mnt/c) startup can take half a minute, so slow isn't failed: only an exit is. The watcher
  // outlives a server that exits and says so in the log ("Failed running '…/server.mjs'"); the session then ends, as
  // npm stop would end it, so the next npm start starts afresh.
  const started = Date.now(), exited = /(Failed|Completed) running '/;
  let slow = false;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 200));
    if (existsSync(join(dataDir, 'server.json'))) {
      const status = JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8'));
      console.log(`AI Control is running in tmux '${session}'.\n${status.url}\nAttach: npm run attach\nStop: npm stop`);
      process.exit(0);
    }
    const output = await logSince(log, offset), alive = running();
    if (!alive || exited.test(output)) {
      try { execFileSync('tmux', ['kill-session', '-t', `=${session}`], { stdio: 'ignore' }); } catch {}
      const lines = output.split('\n').filter(line => line.trim() && !exited.test(line));
      throw new Error(`AI Control did not start.${lines.length ? '\n' + lines.slice(-20).join('\n') : ''}\nLog: .local/server.log`);
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    if (seconds >= 120) {
      console.log(`AI Control is still starting in tmux '${session}'.\nWatch it: npm run attach\nStop: npm stop`);
      process.exit(0);
    }
    if (!slow && seconds >= 10) { slow = true; console.log('Still starting…'); }
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
