import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { fail } from './requests.mjs';
import { runTmux, trustMenu, codexUpdate, updateCodex } from './claude-messaging.mjs';
import { foregroundJob } from './processes.mjs';
import { START_MS } from './recovery.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const names = { claude: 'Claude Code session', codex: 'Codex session' };

// An agent started from here can stop at a question before it registers, such as whether to trust its folder, and until
// it registers the dashboard can't see it. So each new pane is watched until its agent is up. A trust question becomes a
// request: Trust picks Yes in the pane, Exit closes the pane, and answering in the terminal works too. A launch with its
// session id chosen up front (Claude's --session-id, or --resume) also stands in as that session until the real one replaces
// it, for as long as its agent runs in the pane, however long that takes: many Claudes starting at once can take minutes.
// The stand-in goes when the agent quits or fails, its shell back at the prompt; the pane keeps what it said. One never seen
// running failed at once, which shows once the shell has had START_MS to run it.
// Codex's update dialog is spawnAgent's to answer (updateCodex); one still up after updateMs is stuck, so it becomes a
// request too: Update runs the update and starts Codex again, Skip presses Esc.
export class Launches {
  #store; #tmux; #registered; #update; #running; #launches = new Map(); #stopped = false;
  constructor(store, { tmux = runTmux, registered = () => false, update = updateCodex, running = foregroundJob, pollMs = 1000, startMs = 120_000, shellMs = START_MS, keyMs = 150, updateMs = 25_000 } = {}) {
    this.#store = store; this.#tmux = tmux; this.#registered = registered; this.#update = update; this.#running = running; this.pollMs = pollMs; this.startMs = startMs; this.shellMs = shellMs; this.keyMs = keyMs; this.updateMs = updateMs;
  }
  get watching() { return this.#launches.size; }
  // `pane`, `session`, `window` and `shell` are spawnAgent's result; `account` is the Claude account's label.
  watch({ pane, session, window, shell = 0, provider, cwd, account = '', sessionId, command }) {
    const id = sessionId ? `${provider}:${sessionId}` : `${provider}:launch-${pane.replace(/\W/g, '')}`;
    const launch = { id, nativeId: sessionId || '', pane, shell, provider, cwd, account, command, place: [session, window].filter(Boolean).join(':'), startedAt: Date.now(), asking: false, sourceKey: `launch:${randomUUID()}` };
    this.#launches.set(launch.sourceKey, launch);
    this.#follow(launch).catch(() => {}).finally(() => { this.#store.removeSource(launch.sourceKey); this.#launches.delete(launch.sourceKey); });
  }
  // Stand-ins: every launch with a known id, and any launch asking a question.
  list() {
    return [...this.#launches.values()].filter(launch => launch.nativeId || launch.asking).map(launch => ({
      id: launch.id, nativeId: launch.nativeId, provider: launch.provider, title: names[launch.provider] || 'New session', cwd: launch.cwd, project: basename(launch.cwd),
      account: launch.account, status: 'idle', starting: true, updatedAt: launch.startedAt, detail: `Starting in tmux ${launch.place}`, control: true, messaging: { send: false, queue: false }, messages: [],
    }));
  }
  stop() { this.#stopped = true; }
  #screen(pane) { return this.#tmux(['capture-pane', '-p', '-J', '-t', pane]); }
  async #follow(launch) {
    const followed = !!launch.nativeId && !!launch.shell;
    let until = Date.now() + (followed ? this.shellMs : this.startMs), updateSince = 0, ran = false;
    while (!this.#stopped && !this.#registered(launch.id)) {
      // A closed pane (Exit, or closed in tmux) fails the capture, which ends the watch.
      const screen = await this.#screen(launch.pane), update = launch.provider === 'codex' && codexUpdate(screen);
      updateSince = update ? updateSince || Date.now() : 0;
      // 'trust', the stuck update's versions, or false.
      const question = trustMenu(screen) ? 'trust' : !!update && Date.now() - updateSince >= this.updateMs && update;
      if (question !== launch.asking) {
        if (launch.asking) { this.#store.removeSource(launch.sourceKey); until = Date.now() + this.startMs; }
        launch.asking = question;
        if (question) this.#ask(launch);
      }
      const running = followed && await this.#running(launch.shell);
      if (running) ran = true; else if (ran) return;
      if (!launch.asking && !updateSince && !running && Date.now() > until) return;
      await sleep(this.pollMs);
    }
  }
  #ask(launch) {
    if (launch.asking !== 'trust') return this.#store.add({ provider: launch.provider, sessionId: launch.id, kind: 'permission', title: 'Update Codex?', details: launch.asking, actions: [{ value: 'accept', label: 'Update' }, { value: 'decline', label: 'Skip' }] }, async ({ decision }) => {
      if (!codexUpdate(await this.#screen(launch.pane).catch(() => ''))) throw fail('The update question was already answered.', 409);
      if (decision === 'decline') { await this.#tmux(['send-keys', '-t', launch.pane, 'Escape']).catch(() => { throw fail('Could not answer in the terminal.', 503); }); return; }
      // The update takes minutes, longer than the request may; it starts Codex again by itself.
      this.#update(launch.pane, { tmux: this.#tmux, command: launch.command }).catch(() => {});
    }, launch.sourceKey);
    this.#store.add({ provider: launch.provider, sessionId: launch.id, kind: 'permission', title: 'Trust this folder?', details: launch.cwd, actions: [{ value: 'accept', label: 'Trust' }, { value: 'decline', label: 'Exit' }] }, async ({ decision }) => {
      if (decision === 'decline') { await this.#tmux(['kill-pane', '-t', launch.pane]).catch(() => {}); return; }
      await this.#choose(launch.pane, 'yes').catch(e => { throw e.status ? e : fail('Could not answer in the terminal.', 503); });
    }, launch.sourceKey);
  }
  // Moves the menu's mark to the wanted row one key at a time, looking again once the menu redraws, and confirms only there.
  async #choose(pane, want) {
    for (let step = 0; step < 8; step++) {
      const menu = trustMenu(await this.#screen(pane).catch(() => ''));
      if (!menu) throw fail('The folder question was already answered.', 409);
      if (menu.selected === menu[want]) { await this.#tmux(['send-keys', '-t', pane, 'Enter']); return; }
      await this.#tmux(['send-keys', '-t', pane, menu[want] > menu.selected ? 'Down' : 'Up']);
      for (let wait = 0; wait < 10 && trustMenu(await this.#screen(pane).catch(() => ''))?.selected === menu.selected; wait++) await sleep(this.keyMs);
    }
    throw fail('Could not answer in the terminal.', 503);
  }
}
