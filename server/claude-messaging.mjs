import { connect } from 'node:net';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, basename, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail, slashCommand } from './requests.mjs';
import { parentPid, listProcesses, foregroundJob } from './processes.mjs';
import { dataDir } from './config.mjs';
import { extensions, uploadedImages, uploadDigest } from './uploads.mjs';

export const runTmux = (args, input) => new Promise((resolve, reject) => {
  const child = execFile('tmux', args, { timeout: 3000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  child.stdin.on('error', () => {}); // tmux exits without reading stdin for most commands
  child.stdin.end(input);
});
// A new agent gets a window in the tmux session already working in this project, else in a session
// named after it. The command is typed into a shell, so an error or exit stays readable there.
// configDir starts Claude under another account (CLAUDE_CONFIG_DIR); empty means the default ~/.claude. codeModeOff starts
// it without experimental Code Mode: Claude Code reads the shell's =0 before settings.json's env, so it wins over that.
// `args` follow the agent's name (recovery.mjs's resume arguments: ids and modes, nothing a shell would read).
export async function spawnAgent(cwd, provider, { configDir = '', sessionId, model, effort, approveForMe = false, codeModeOff = false, args = [], tmux = runTmux, update = updateCodex } = {}) {
  if (!['claude', 'codex', 'opencode'].includes(provider)) throw fail('Unknown agent.');
  if (provider === 'opencode' && !/^ses[\w-]+$/.test(sessionId || '')) throw fail('Invalid OpenCode session ID.');
  if (provider === 'claude' && sessionId !== undefined && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(sessionId)) throw fail('Invalid Claude session ID.');
  if (args.some(arg => !/^[\w-]+$/.test(arg))) throw fail('Unexpected agent arguments.');
  const panes = (await tmux(['list-panes', '-a', '-F', '#{session_name}\t#{pane_current_path}']).catch(() => '')).split('\n').map(line => line.split('\t'));
  // npm stop ends the server's own session, so agents never go there.
  let name = panes.find(([session, path]) => path === cwd && session !== 'aiControl')?.[0] || basename(cwd).replace(/[^\w-]/g, '_');
  if (name === 'aiControl') name += '-agents';
  // A detached session is 80×24 unless sized, too short for Claude's prompt box under a notice; readyPane would then
  // see no prompt. -x/-y also set the session's default-size, so later windows get it until a client attaches.
  const target = panes.some(([session]) => session === name) ? ['new-window', '-t', `=${name}:`] : ['new-session', '-s', name, '-x', '160', '-y', '50'];
  try {
    const pane = (await tmux([...target, '-d', '-c', cwd, '-n', provider, '-P', '-F', '#{pane_id}'])).trim();
    // A plain `codex` joins the shared app server the dashboard watches; any -c override runs a private one it never sees.
    const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
    let command = provider === 'opencode' ? [process.execPath, fileURLToPath(new URL('../scripts/opencode-terminal.mjs', import.meta.url)), sessionId].map(quote).join(' ')
      : provider === 'codex' ? 'codex' : configDir ? `CLAUDE_CONFIG_DIR=${quote(configDir)} claude` : 'claude';
    // Explicit permission options can start a private server. Target the dashboard's local daemon and project.
    if (provider === 'codex' && approveForMe === true) command += ' --remote unix:// --cd "$PWD" --approve-for-me';
    if (provider === 'claude') {
      if (codeModeOff === true) command = `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=0 ${command}`;
      // An id chosen here lets the dashboard show the session before Claude registers it (launches.mjs).
      if (sessionId) command += ` --session-id ${sessionId}`;
      if (model) command += ` --model ${quote(model)}`;
      if (effort && claudeEfforts.includes(effort)) command += ` --effort ${quote(effort)}`;
    }
    if (args.length) command += ` ${args.join(' ')}`;
    await tmux(['send-keys', '-t', pane, command, 'Enter']);
    if (provider === 'codex') update(pane, { tmux, command }).catch(() => {});
    // A Codex launch keeps its command, so an update answered from the dashboard (launches.mjs) can start it again.
    // `shell` is the pane's shell, by pid: paneStates tells by it whether what was typed there still runs.
    const [window = '', shell] = (await tmux(['display-message', '-p', '-t', pane, '#{window_index}\t#{pane_pid}']).catch(() => '')).trim().split('\t');
    return { session: name, pane, window, shell: Number(shell) || 0, ...provider === 'codex' ? { command } : {} };
  } catch { throw fail('Could not open a tmux window.', 503); }
}
// What became of panes spawnAgent opened ({ pane, shell }), by pane id: 'running' while the command typed there runs,
// 'idle' with its shell back at the prompt, 'gone' once closed (or held by another shell, after tmux restarted).
// Null when tmux didn't answer, which says nothing; tmux saying there's no server means no panes.
export async function paneStates(panes, { tmux = runTmux, foreground = foregroundJob } = {}) {
  let rows = '';
  try { rows = await tmux(['list-panes', '-a', '-F', '#{pane_id}\t#{pane_pid}']); } catch (error) { if (error.code !== 1 && error.code !== 'ENOENT') return null; }
  const shells = new Map(rows.split('\n').map(line => line.split('\t')).map(([pane, pid]) => [pane, Number(pid)]));
  return new Map(await Promise.all(panes.map(async ({ pane, shell }) => {
    const pid = shells.get(pane);
    return [pane, !pid || (shell && pid !== shell) ? 'gone' : await foreground(pid) ? 'running' : 'idle'];
  })));
}
// Codex's startup update dialog ("Update available · 0.172.0 → 0.174.0", then "› 1. Update now"), as its versions, or null.
export function codexUpdate(screen = '') {
  const versions = /Update available\W*(\S+\s*(?:→|->)\s*\S+)/.exec(screen)?.[1];
  return versions && /^\s*›?\s*1\.\s*Update now/m.test(screen) ? versions : null;
}
// The thread only loads past Codex's startup update prompt, so take its default, Update now; the update ends Codex, so
// start it again once it reports success. Codex draws its prompt ("Ask Codex…") a moment before the dialog over it, so
// only a trust question ends the wait early. One update per pane at a time, so Codex is never typed into Codex.
const updating = new Set();
export async function updateCodex(pane, { tmux = runTmux, command = 'codex', pollMs = 1000, startMs = 20_000, updateMs = 180_000 } = {}) {
  if (updating.has(pane)) return false;
  updating.add(pane);
  try {
    const screen = () => tmux(['capture-pane', '-p', '-J', '-t', pane]).catch(() => '');
    const wait = () => new Promise(resolve => setTimeout(resolve, pollMs));
    for (const end = Date.now() + startMs; Date.now() < end; await wait()) {
      const text = await screen();
      if (/Trust and continue/.test(text) || trustMenu(text)) return false;
      if (!codexUpdate(text) || !/›\s*1\.\s*Update now/.test(text)) continue;
      await tmux(['send-keys', '-t', pane, 'Enter']);
      for (const until = Date.now() + updateMs; Date.now() < until; await wait()) {
        if (/Update ran successfully/.test(await screen())) { await tmux(['send-keys', '-t', pane, command, 'Enter']); return true; }
      }
      return false;
    }
    return false;
  } finally { updating.delete(pane); }
}
// The question an agent asks before its first start in a folder its account hasn't trusted (Claude takes a trusted parent
// folder's word; Codex asks per git repository), as { yes, no, selected } menu rows, or null. Ink breaks the question
// across rows by the pane's width, so any whitespace may separate its words. ❯ (Claude) or › (Codex) marks the choice.
const trustQuestions = ['Is this a project you created or one you trust?', 'Do you trust the files in this folder?', 'Do you trust the contents of this directory?']
  .map(question => new RegExp(question.split(' ').map(word => word.replace(/[?]/g, '\\?')).join('\\s+')));
export function trustMenu(screen = '') {
  if (!trustQuestions.some(question => question.test(screen))) return null;
  const options = screen.split('\n').map(row => /^\s*([❯›])?\s*(?:\d+\.\s+)?((?:Yes|No)\b.*?)\s*$/.exec(row)).filter(Boolean);
  const menu = { yes: options.findIndex(([, , label]) => label.startsWith('Yes')), no: options.findIndex(([, , label]) => label.startsWith('No')), selected: options.findIndex(([, mark]) => mark) };
  return Object.values(menu).every(row => row >= 0) ? menu : null;
}
// A numbered dialog on Claude's screen ("Do you want to proceed?  ❯ 1. Yes  2. No  Esc to cancel"), as { question, details,
// options }, or null. The options are the numbered rows above the Esc footer (Ink wraps a long one onto indented rows),
// the question is the row above them and the details what the dialog shows above that, up to its top rule.
export function terminalDialog(screen = '') {
  const rows = screen.split('\n').map(row => row.replaceAll(' ', ' ').trimEnd()), option = row => /^\s*(?:❯\s*)?(\d)\.\s+(\S.*)$/.exec(row);
  const picker = resumePicker(rows) || selectMenu(rows);
  if (picker) return picker;
  // Some dialogs (/model's "Switch model?") draw no Esc footer; then the options end the screen and one is selected.
  const esc = rows.findLastIndex(row => /\bEsc to (?:cancel|exit)\b/i.test(row)), footer = esc >= 0 ? esc : rows.findLastIndex(row => row.trim()) + 1;
  const first = rows.findLastIndex((row, i) => i < footer && option(row)?.[1] === '1');
  if (first < 0 || (esc < 0 && !rows.slice(first, footer).some(row => /^\s*❯\s*\d\./.test(row)))) return null;
  const options = [];
  for (const row of rows.slice(first, footer)) {
    const match = option(row);
    if (match && Number(match[1]) !== options.length + 1) return null;
    if (match) options.push(match[2].trim());
    else if (row.trim()) options[options.length - 1] += ` ${row.trim()}`;
  }
  let at = first - 1;
  while (at >= 0 && !rows[at].trim()) at--;
  const question = rows[at]?.trim(), rule = row => /^\s*[─╌▔]{8,}\s*$/.test(row);
  if (options.length < 2 || !question || rule(rows[at])) return null;
  const top = Math.max(rows.findLastIndex((row, i) => i < at && /^\s*[─▔]{8,}\s*$/.test(row)), at - 21);
  // The auto-deny countdown ("…will automatically block this request in 0:40") ticks every second; kept, each capture
  // would be a new dialog and the request id the dashboard holds stale before anyone can answer.
  const details = rows.slice(top + 1, at).filter(row => row.trim() && !rule(row)).map(row => row.replace(/^\s*│\s?/, '').replace(/(\bautomatically\b.*?) in \d+:\d\d\b/i, '$1').trim()).join('\n').slice(0, 4000);
  return { question: question.slice(0, 300), details, options };
}
// /resume's session picker, which takes arrow keys, not numbers: "Resume session (1 of 50)", then a title row (❯ marks the
// selected one, ↑/↓ the ends of the visible window) over a "3 minutes ago · main · 314MB" row each, down to its key hints.
// The options are the visible sessions; `selected` is the ❯ one's index.
function resumePicker(rows) {
  const top = rows.findLastIndex(row => /^\s*Resume session \(\d+ of \d+\)/.test(row));
  if (top < 0) return null;
  const end = rows.findIndex((row, i) => i > top && /Enter to resume/.test(row)), options = [];
  if (end < 0) return null;
  let selected = -1;
  for (let i = top + 1; i < end; i++) {
    const title = /^\s*([❯↑↓])?\s+(\S.*)$/.exec(rows[i]), meta = /^\s+(\S.*\b(?:ago|now)\b.*·.*)$/.exec(rows[i + 1] || '');
    if (!title || !meta) continue;
    if (title[1] === '❯') selected = options.length;
    options.push(`${title[2].trim()} · ${meta[1].trim()}`); i++;
  }
  return selected < 0 ? null : { question: rows[top].trim(), details: '', options, selected };
}
// A menu without numbers, picked with arrow keys and Enter ("This session belongs to another organization" when the login
// changed): a ❯ row and the rows indented like its label, above an "Enter to confirm" footer. The question is the
// dialog's first row under its top rule, the details the rows between it and the options. Numbered menus with this footer
// (the trust question) are left to number keys. ponytail: an option Ink wraps onto a second row reads as two options.
function selectMenu(rows) {
  const footer = rows.findLastIndex(row => /\bEnter to confirm\b/.test(row));
  const cursor = rows.findLastIndex((row, i) => i < footer && /^\s*❯\s+\S/.test(row));
  if (cursor < 0) return null;
  const col = /^\s*❯\s+/.exec(rows[cursor])[0].length, item = i => i === cursor || /^ *$/.test(rows[i].slice(0, col)) && /\S/.test(rows[i][col] || '');
  let start = cursor, end = cursor + 1;
  while (start > 0 && item(start - 1)) start--;
  while (end < footer && item(end)) end++;
  const options = rows.slice(start, end).map(row => row.slice(col).trim()), top = rows.findLastIndex((row, i) => i < start && /^\s*[─▔]{8,}\s*$/.test(row));
  const [question, ...details] = rows.slice(top + 1, start).map(row => row.trim()).filter(Boolean);
  if (options.length < 2 || options.some(option => /^\d\.\s/.test(option)) || top < 0 || start - top > 25 || !question) return null;
  return { question: question.slice(0, 300), details: details.join('\n').slice(0, 4000), options, selected: cursor - start };
}
export const dialogKey = dialog => JSON.stringify([dialog.question, dialog.details, dialog.options]);
// A captured screen's rows without what's drawn dim (SGR 2), which is how Claude draws its placeholder ('Try "…"').
// Attributes run on from row to row; the colour codes' arguments (38;5;n, 38;2;r;g;b) are skipped, not read as codes.
function undimmedRows(screen, dimOnly = false) {
  let dim = false;
  return screen.split('\n').map(row => row.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').split(/(\x1b\[[\d;:?]*[ -/]*[@-~])/).map(part => {
    const sgr = /^\x1b\[([\d;:]*)m$/.exec(part);
    if (!sgr) return part.startsWith('\x1b') || dim !== dimOnly ? '' : part;
    const codes = sgr[1].split(';');
    for (let i = 0; i < codes.length; i++) {
      const code = Number(codes[i] || 0);
      if ([38, 48, 58].includes(code)) i += { 5: 2, 2: 4 }[codes[i + 1]] || 0;
      else if (code === 2) dim = true;
      else if (code === 0 || code === 22) dim = false;
    }
    return '';
  }).join(''));
}
const tmuxPaneId = record => /\.(%\d+)$/.exec(record.tmux || '')?.[1];
export const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];

// Sessions in tmux get the text typed into their pane: Claude sees the user's own
// prompt, queued like terminal input while busy. Other sessions fall back to the
// cross-session inbox, where Claude sees a message from another session.
export class ClaudeMessaging {
  submissions = new Map();
  sockets = new Set();
  typing = Promise.resolve();
  constructor({ alive, openSocket = connect, stat = lstat, canonical = realpath, uid = process.getuid?.(), platform = process.platform, timeoutMs = 5000, tmux = runTmux, parent = parentPid, pollMs = 100, settleMs = 3000, exitMs = 15_000, processes = listProcesses, signal = (pid, name) => process.kill(pid, name), uploadDir = join(dataDir, 'uploads') } = {}) {
    Object.assign(this, { uploadDir, alive, openSocket, stat, canonical, uid, platform, timeoutMs, tmux, parent, pollMs, settleMs, exitMs, processes, signal });
  }
  async available(record) {
    if (tmuxPaneId(record)) return 'tmux';
    return await this.inboxAvailable(record) ? 'inbox' : '';
  }
  async inboxAvailable(record) {
    const path = record.messagingSocketPath;
    if (record.peerProtocol !== 1 || !Number.isSafeInteger(record.pid) || record.pid < 1 || !record.procStart || typeof path !== 'string' || normalize(path) !== path || basename(path) !== `${record.pid}.sock`) return false;
    const parent = dirname(path);
    const allowed = [`/run/user/${this.uid}/cc-socks`, '/tmp/cc-socks', `/tmp/cc-socks-${this.uid}`];
    if (this.platform === 'darwin') allowed.push('/private/tmp/cc-socks', `/private/tmp/cc-socks-${this.uid}`);
    if (!allowed.includes(parent)) return false;
    try {
      // /tmp itself is a system symlink on macOS; no socket or account-directory symlinks are allowed.
      const expected = this.platform === 'darwin' ? path.replace(/^\/tmp\//, '/private/tmp/') : path;
      if (await this.canonical(path) !== expected) return false;
      const [socket, directory] = await Promise.all([this.stat(path), this.stat(parent)]);
      return socket.isSocket() && directory.isDirectory() && socket.uid === this.uid && directory.uid === this.uid && !(socket.mode & 0o077) && !(directory.mode & 0o077);
    } catch { return false; }
  }
  // The registered pane must still host this Claude process, so keys never reach another program.
  async verifiedPane(record) {
    const pane = tmuxPaneId(record);
    if (!pane) return null;
    try {
      const panePid = Number((await this.tmux(['display-message', '-p', '-t', pane, '#{pane_pid}'])).trim());
      for (let pid = record.pid, i = 0; pid > 1 && i < 8; i++, pid = await this.parent(pid)) if (pid === panePid) return pane;
    } catch { /* pane gone or tmux unavailable */ }
    return null;
  }
  async send(record, body) {
    const images = uploadedImages(body?.images);
    if (typeof body?.text !== 'string' || !(body.text.trim() || images.length) || body.text.length > 12_000) throw fail('Enter a message of 1–12,000 characters.');
    if (body.mode !== 'send' || !/^[a-f0-9-]{36}$/i.test(body.clientMessageId || '')) throw fail('Invalid message submission.');
    const key = `${record.sessionId}:${body.clientMessageId}`;
    const previous = this.submissions.get(key);
    if (previous) {
      if (previous.text !== body.text || previous.digest !== uploadDigest(images)) throw fail('This message ID was already used.', 409);
      return previous.promise;
    }
    if (this.submissions.size >= 1000) this.submissions.delete(this.submissions.keys().next().value);
    const entry = { text: body.text, digest: uploadDigest(images) };
    entry.promise = this.deliver(record, body, images).catch(error => {
      // Retry only when nothing reached Claude.
      if (error.status !== 504) this.submissions.delete(key);
      throw error;
    });
    this.submissions.set(key, entry);
    return entry.promise;
  }
  async deliver(record, body, images = []) {
    if (tmuxPaneId(record)) {
      const pane = await this.readyPane(record, false);
      if (pane) return this.type(pane, body, images);
    } else if (!await this.alive(record.pid, record.procStart)) throw fail('Claude is no longer running. Refresh before sending.', 409);
    if (!await this.inboxAvailable(record)) throw fail('Claude has no tmux pane or inbox to receive messages.', 409);
    if (images.length) throw fail('Images can only be sent to Claude running in tmux.', 409);
    // The inbox delivers text as a message from another session, so a /command would not run.
    const command = slashCommand(body.text);
    if (command) throw fail(`${command} only works typed into Claude’s terminal; run Claude in tmux to send it from here.`, 409);
    return this.post(record, body);
  }
  // Enter or Escape on an open dialog would pick one of its options, so keys go only to a quiet prompt.
  async readyPane(record, required = true) {
    if (!await this.alive(record.pid, record.procStart)) throw fail('Claude is no longer running. Refresh before sending.', 409);
    if (record.status === 'waiting' || record.waitingFor) throw fail('Claude is waiting on a prompt in its terminal.', 409);
    const pane = await this.verifiedPane(record);
    // Statuses Claude adds over time, such as 'shell' (at its prompt while background shells run), are judged on
    // screen: a dialog takes the prompt box's place.
    if (!['idle', 'busy'].includes(record.status) && (!pane || await this.inputText(pane) === null)) throw fail('Claude is waiting on a prompt in its terminal.', 409);
    if (!pane && required) throw fail('Run Claude inside tmux to control it from here.', 409);
    return pane;
  }
  async interrupt(record) {
    const pane = await this.readyPane(record);
    if (record.status !== 'busy') throw fail('Claude is not working right now.', 409);
    try { await this.tmux(['send-keys', '-t', pane, 'Escape']); } catch { throw fail('Could not reach Claude’s tmux pane.', 503); }
    return { ok: true };
  }
  // /effort runs immediately, even mid-turn.
  async setEffort(record, effort) {
    if (!claudeEfforts.includes(effort)) throw fail('Unknown effort level.');
    await this.type(await this.readyPane(record), { text: `/effort ${effort}`, clientMessageId: randomUUID(), requireEmpty: true });
    return { ok: true };
  }
  async setModel(record, model) {
    if (typeof model !== 'string' || !/^[a-zA-Z0-9][\w.:[\]/-]{0,199}$/.test(model)) throw fail('Invalid model.');
    await this.type(await this.readyPane(record), { text: `/model ${model}`, clientMessageId: randomUUID(), requireEmpty: true });
    return { ok: true };
  }
  // What Claude's Bash tool still runs, in the foreground or background (dev servers, monitors): each command is a shell,
  // a child of Claude, that sources Claude's shell snapshot. Named by what that shell started.
  async commands(pid) {
    const all = await this.processes();
    return all.filter(child => child.ppid === pid && child.args.includes('/shell-snapshots/')).map(shell => all.find(child => child.ppid === shell.pid)?.args || 'a shell command');
  }
  // What's typed at Claude's prompt: '' when it's empty, null when no prompt shows (a dialog, or Claude has gone).
  // The input box is the prompt line, and the lines it wraps onto, between two rules. A slash command's menu opens under
  // the box with its own ❯ on the row after the bottom rule; no rule closes it, so it isn't taken for the box.
  async inputText(pane) {
    const screen = await this.tmux(['capture-pane', '-p', '-e', '-J', '-t', pane]).catch(() => null);
    if (screen === null) return null;
    const rows = undimmedRows(screen), rule = row => /^\s*─/.test(row ?? '');
    const start = rows.findLastIndex((row, i) => rule(rows[i - 1]) && /^\s*[❯>]/.test(row) && rows.some((later, j) => j > i && rule(later))), end = rows.findIndex((row, i) => i > start && rule(row));
    if (start < 0 || end < 0) return null;
    return rows.slice(start, end).join('\n').replace(/^\s*[❯>]/, '').replaceAll('\u00a0', ' ').trim();
  }
  // The numbered dialog showing in a verified pane, or null.
  async dialog(record) {
    if (record.parkedJobId || !await this.alive(record.pid, record.procStart)) return null;
    const pane = await this.verifiedPane(record), screen = pane && await this.tmux(['capture-pane', '-p', '-J', '-t', pane]).catch(() => null);
    const dialog = screen && terminalDialog(screen);
    return dialog ? { ...dialog, pane } : null;
  }
  // Picks a dialog's option with its number key, only while that same dialog still shows.
  async choose(record, dialog, number) {
    const now = await this.dialog(record);
    if (!now || now.pane !== dialog.pane || dialogKey(now) !== dialogKey(dialog)) throw fail('That prompt is no longer showing. Check Claude’s terminal.', 409);
    if (!Number.isInteger(number) || number < 1 || number > now.options.length) throw fail('Invalid decision.');
    if (now.selected !== undefined) return this.pick(record, now, number - 1);
    try { await this.tmux(['send-keys', '-t', now.pane, String(number)]); } catch { throw fail('Could not reach Claude’s tmux pane.', 503); }
    return { ok: true };
  }
  // Moves a picker's ❯ onto the wanted row with arrow keys and presses Enter once the screen shows it there.
  async pick(record, dialog, want) {
    const steps = want - dialog.selected, target = dialog.options[want];
    try {
      if (steps) await this.tmux(['send-keys', '-t', dialog.pane, ...Array(Math.abs(steps)).fill(steps > 0 ? 'Down' : 'Up')]);
      if (!await this.until(async () => { const now = await this.dialog(record); return now?.options[now.selected] === target; }, this.settleMs)) throw fail('Could not select that option. Check Claude’s terminal.', 409);
      await this.tmux(['send-keys', '-t', dialog.pane, 'Enter']);
    } catch (error) { throw error.status ? error : fail('Could not reach Claude’s tmux pane.', 503); }
    return { ok: true };
  }
  // Suggestions exist only in Claude's interactive screen, as dim text in an otherwise empty prompt.
  async suggestion(record) {
    if (!['idle', 'shell'].includes(record.status) || record.parkedJobId || record.waitingFor || !await this.alive(record.pid, record.procStart)) return '';
    const pane = await this.verifiedPane(record);
    if (!pane) return '';
    const screen = await this.tmux(['capture-pane', '-p', '-e', '-J', '-t', pane]).catch(() => '');
    const rows = undimmedRows(screen), dim = undimmedRows(screen, true), rule = row => /^\s*─/.test(row ?? '');
    const start = rows.findLastIndex((row, i) => rule(rows[i - 1]) && /^\s*[❯>]/.test(row) && rows.some((later, j) => j > i && rule(later)));
    const end = rows.findIndex((row, i) => i > start && rule(row));
    if (start < 0 || end < 0 || rows.slice(start, end).join('').replace(/^\s*[❯>]/, '').replaceAll('\u00a0', ' ').trim()) return '';
    const text = dim.slice(start, end).join('\n').replaceAll('\u00a0', ' ').trim();
    return !text || /^Try ["“]/.test(text) || text.length > 12000 ? '' : text;
  }
  // Types a command only into an empty prompt. `recheck` runs once it shows there, just before Enter; if it throws, the
  // command is wiped again.
  async typeAlone(pane, command, recheck) {
    const typed = () => this.inputText(pane);
    const before = await typed();
    if (before === null) throw fail('Claude’s prompt isn’t showing. Check its terminal.', 409);
    if (before) throw fail('There’s a draft in Claude’s prompt. Send or clear it first.', 409);
    await this.paste(pane, command, randomUUID());
    try {
      if (!await this.until(async () => await typed() === command, this.settleMs)) throw fail(`Could not type ${command} into Claude’s prompt. Check its terminal.`, 503);
      await recheck();
    } catch (error) {
      if ((await typed())?.endsWith(command)) await this.tmux(['send-keys', '-t', pane, ...Array(command.length).fill('BSpace')]).catch(() => {});
      throw error;
    }
    try { await this.tmux(['send-keys', '-t', pane, 'Enter']); } catch { throw fail(`${command} is in Claude’s prompt but Enter failed. Check the terminal.`, 504); }
  }
  // Starts over in the same pane. A parked session has no prompt of its own to type into, and its status is stale.
  async clear(record, recheck) {
    if (record.parkedJobId) throw fail('A parked session has no prompt to clear.', 409);
    const pane = await this.readyPane(record);
    if (record.status !== 'idle') throw fail('Claude is working. Stop it first.', 409);
    return this.queue(async () => { await this.typeAlone(pane, '/clear', recheck); return { ok: true }; });
  }
  // Ends the session with /exit, typed like any command above. Done when the process has gone.
  // Outside tmux, an interactive Claude gets SIGTERM instead, which it takes like /exit: it quits within a second or two,
  // its terminal gets its shell back and the session can be resumed. A draft in its prompt can't be seen, so it goes too.
  // So does a parked Claude, in tmux or not: it has no prompt of its own to type into, and its status is stale.
  async fire(record, recheck) {
    const parked = !!record.parkedJobId, pane = parked ? null : await this.readyPane(record, false);
    if (!parked && record.status !== 'idle') throw fail('Claude is working. Stop it first.', 409);
    if (!pane) {
      if (record.kind !== 'interactive') throw fail('Only terminal sessions can be fired.', 409);
      await recheck();
      if (!await this.alive(record.pid, record.procStart)) return { ok: true };
      try { this.signal(record.pid, 'SIGTERM'); } catch { throw fail('Could not signal Claude.', 503); }
      if (!await this.until(async () => !await this.alive(record.pid, record.procStart), this.exitMs)) throw fail('Claude is still running after SIGTERM. Check its terminal.', 504);
      return { ok: true };
    }
    return this.queue(async () => {
      await this.typeAlone(pane, '/exit', recheck);
      if (!await this.until(async () => !await this.alive(record.pid, record.procStart), this.exitMs)) throw fail('Claude is still running after /exit. Check its terminal.', 504);
      return { ok: true };
    });
  }
  // An explicit force close signals only the verified Claude process, never its process group.
  async forceFire(record, recheck) {
    if (record.kind !== 'interactive' && !tmuxPaneId(record)) throw fail('Only terminal sessions can be fired.', 409);
    await recheck();
    if (!await this.alive(record.pid, record.procStart)) return { ok: true };
    try { this.signal(record.pid, 'SIGTERM'); } catch { throw fail('Could not signal Claude.', 503); }
    if (await this.until(async () => !await this.alive(record.pid, record.procStart), this.exitMs)) return { ok: true };
    await recheck();
    if (!await this.alive(record.pid, record.procStart)) return { ok: true };
    try { this.signal(record.pid, 'SIGKILL'); } catch { throw fail('Could not force close Claude.', 503); }
    if (!await this.until(async () => !await this.alive(record.pid, record.procStart), this.exitMs)) throw fail('Claude is still running after force close. Check its terminal.', 504);
    return { ok: true };
  }
  async paste(pane, text, id) {
    const buffer = `ai-control-${id}`;
    try {
      await this.tmux(['copy-mode', '-q', '-t', pane]);
      await this.tmux(['load-buffer', '-b', buffer, '-'], text);
      await this.tmux(['paste-buffer', '-d', '-p', '-r', '-b', buffer, '-t', pane]);
    } catch { throw fail('Could not type into Claude’s tmux pane. Refresh and try again.', 503); }
  }
  async until(check, ms) {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, this.pollMs))) if (await check()) return true;
    return check();
  }
  // One paste and Enter at a time, so concurrent sends never interleave.
  queue(run) {
    const result = this.typing.then(run, run);
    this.typing = result.catch(() => {});
    return result;
  }
  // Claude takes a pasted path to an image file as an attachment ([Image #1]), so each image is written to a file
  // there and its path pasted before the text. Sessions and their subagents read that path long after the paste,
  // so a sent image stays for a day and is swept on a later upload; only a failed paste drops it at once.
  async saveImages(images, id) {
    if (!images.length) return [];
    await mkdir(this.uploadDir, { recursive: true, mode: 0o700 });
    const old = Date.now() - 86_400_000;
    for (const name of await readdir(this.uploadDir).catch(() => [])) if ((await stat(join(this.uploadDir, name)).catch(() => null))?.mtimeMs < old) await rm(join(this.uploadDir, name), { force: true });
    const files = images.map((image, index) => join(this.uploadDir, `${id}-${index + 1}.${extensions[image.type]}`));
    try { await Promise.all(files.map((file, index) => writeFile(file, images[index].bytes, { mode: 0o600 }))); }
    catch { await this.dropImages(files); throw fail('Could not save the images for Claude.', 503); }
    return files;
  }
  dropImages(files) {
    return Promise.all(files.map(file => rm(file, { force: true }))).catch(() => {});
  }
  type(pane, body, images = []) {
    // Strip control characters so text cannot end the bracketed paste or send keys.
    const text = body.text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    const run = async () => {
      if (body.requireEmpty && await this.inputText(pane) !== '') throw fail('Clear the draft in Claude’s terminal before changing its settings.', 409);
      const files = await this.saveImages(images, body.clientMessageId);
      try {
        const chips = async () => (await this.inputText(pane))?.match(/\[Image #\d+\]/g)?.length ?? 0;
        const [before, drafted] = files.length ? [await chips(), await this.inputText(pane) !== ''] : [0, true];
        try {
          for (const [index, file] of files.entries()) {
            await this.paste(pane, file, `${body.clientMessageId}-${index}`);
            if (!await this.until(async () => await chips() > before + index, this.settleMs)) throw fail('Claude did not take an image. Check its terminal and try again.', 503);
          }
        } catch (error) {
          // Leave no half-built message behind, unless the prompt already held someone's draft.
          if (!drafted) await this.tmux(['send-keys', '-t', pane, 'C-u']).catch(() => {});
          throw error;
        }
        // The note tells Claude the paths above are temporary, so it copies an image before passing it on.
        const note = files.length ? `${text.trim() ? '\n' : ''}(Image files are deleted after 24 h; copy one to keep it.)` : '';
        await this.paste(pane, files.length ? ` ${text}${note}` : text, body.clientMessageId);
      } catch (error) { await this.dropImages(files); throw error; }
      // A busy or long session can take a while to take in a paste, and an early Enter hits an empty
      // prompt. So wait until the text shows in the input line, press Enter, and press again only
      // while our own text is still visibly there (so a retry can never confirm a dialog).
      const snippet = text.split('\n').find(line => line.trim())?.trim().replace(/\s+/g, ' ').slice(0, 20) || (images.length ? '[Image #' : '');
      // The prompt box itself, not a ❯ row of the agent picker that can sit below it.
      const inInput = async () => {
        const line = (await this.inputText(pane))?.replace(/\s+/g, ' ') ?? '';
        return line.includes(snippet) || line.includes('[Pasted text');
      };
      await this.until(inInput, this.settleMs);
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await this.tmux(['send-keys', '-t', pane, 'Enter']); }
        catch { throw fail('The text is in Claude’s prompt but Enter failed. Check the terminal before sending again.', 504); }
        if (await this.until(async () => !await inInput(), this.settleMs / 2)) return { status: 'sent', via: 'tmux', clientMessageId: body.clientMessageId };
      }
      throw fail('The text is in Claude’s prompt but was not submitted. Press Enter in the terminal.', 504);
    };
    return this.queue(run);
  }
  post(record, body) {
    const frame = JSON.stringify({ type: 'user', session_id: record.sessionId, uuid: body.clientMessageId, msgV: 1, msg_id: `cc-msg-${body.clientMessageId.replaceAll('-', '')}`, priority: 'next', message: { role: 'user', content: body.text } }) + '\n';
    return new Promise((resolve, reject) => {
      let socket, finished = false, written = false;
      const done = error => {
        if (finished) return;
        finished = true; clearTimeout(timer);
        this.sockets.delete(socket); socket?.destroy();
        if (error) reject(fail(written ? 'Delivery to Claude is unconfirmed. Check the original session before sending another copy.' : 'Could not connect to Claude. Refresh and try again.', written ? 504 : 503));
        else resolve({ status: 'submitted', via: 'inbox', clientMessageId: body.clientMessageId });
      };
      const timer = setTimeout(() => done(new Error('timeout')), this.timeoutMs);
      try {
        socket = this.openSocket(record.messagingSocketPath);
        this.sockets.add(socket);
        socket.once('connect', async () => {
          try {
            if (!await this.alive(record.pid, record.procStart) || !await this.inboxAvailable(record)) { done(new Error('stale session')); return; }
            if (finished) return;
            written = true;
            socket.end(frame, () => done());
          } catch (error) { done(error); }
        });
        socket.once('error', done);
        socket.once('close', () => { if (!finished) done(new Error('closed')); });
      } catch (error) { done(error); }
    });
  }
  stop() { for (const socket of this.sockets) socket.destroy(); }
}
