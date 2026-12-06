// Follow a chat only while the reader is at its end. Keep a visible message
// anchored when a rolling history removes older entries above the viewport.
export class HistoryScroll {
  constructor(viewport, latestButton, loadOlder) {
    this.viewport = viewport;
    this.latestButton = latestButton;
    this.following = true;
    this.lastTop = 0;
    if (loadOlder) {
      // Spend one request per gesture, even if prepending a collapsed run adds no height.
      this.paging = new AbortController();
      const listen = (type, fn) => viewport.addEventListener(type, fn, { passive: true, signal: this.paging.signal });
      let armed = false, lastWheel = -Infinity, touch;
      this.nearTop = () => {
        if (!armed || !viewport.clientHeight || viewport.scrollTop > viewport.clientHeight) return;
        armed = false;
        loadOlder();
      };
      listen('wheel', event => {
        if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
        if (event.deltaY < 0) {
          if (event.timeStamp - lastWheel > 220) armed = true;
          lastWheel = event.timeStamp;
          this.nearTop();
        } else { lastWheel = -Infinity; armed = false; }
      });
      listen('touchstart', event => { armed = false; touch = event.touches.length === 1 ? event.touches[0] : null; });
      listen('touchmove', event => {
        if (!touch || event.touches.length !== 1) return;
        const finger = event.touches[0], dy = finger.clientY - touch.clientY;
        if (Math.abs(dy) < 8) return;
        armed = dy > 0 && Math.abs(finger.clientX - touch.clientX) <= dy;
        touch = null;
        this.nearTop();
      });
      listen('touchcancel', () => { armed = false; touch = null; });
      listen('pointerdown', event => { if (event.pointerType === 'mouse') armed = event.target === viewport; });
      listen('keydown', event => {
        if (event.repeat) return;
        armed = ['ArrowUp', 'PageUp', 'Home'].includes(event.key);
        this.nearTop();
      });
    }
    // Only scrolling up leaves the end. The scroll event of a jump can arrive after late content
    // (fonts, layout) has grown the history, which would otherwise stop following just short of the end.
    this.onScroll = () => {
      // Safari's bounce can carry scrollTop outside either end without the reader changing direction.
      const end = viewport.scrollHeight - viewport.clientHeight, top = Math.max(0, Math.min(viewport.scrollTop, end));
      // A shorter history or a taller viewport pulls the end up to a following reader: the browser clamps scrollTop,
      // and Firefox reports it before ResizeObserver runs. Still at the end, they have not scrolled up.
      const upward = top < this.lastTop && !(this.following && end - top < 1);
      if (upward) this.following = false;
      else if (top > this.lastTop && this.atBottom()) this.following = true;
      this.lastTop = top;
      if (upward) this.nearTop?.();
      this.updateButton();
      // Where a reader settles, kept for when a new width (the gallery, a turned phone) reflows everything above.
      clearTimeout(this.settling); this.settling = setTimeout(() => { this.place = this.capture(); }, 120);
    };
    this.onLatest = () => { this.jumpToLatest(); viewport.focus({ preventScroll: true }); };
    this.onClick = event => {
      const summary = event.target.closest?.('summary');
      if (summary?.parentElement?.tagName === 'DETAILS' && !summary.parentElement.open) {
        this.following = false;
        this.updateButton();
      }
    };
    this.onToggle = event => {
      if (event.target.reopened) { delete event.target.reopened; return; }
      if (event.target.tagName === 'DETAILS' && event.target.open) {
        this.following = false;
        this.updateButton();
      }
    };
    viewport.addEventListener('scroll', this.onScroll, { passive: true });
    viewport.addEventListener('click', this.onClick);
    viewport.addEventListener('toggle', this.onToggle, true);
    latestButton.addEventListener('click', this.onLatest);
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this.resized());
      this.observer.observe(viewport);
      if (viewport.firstElementChild) this.observer.observe(viewport.firstElementChild);
    }
    this.updateButton();
  }
  atBottom() { return this.viewport.scrollHeight - this.viewport.clientHeight - this.viewport.scrollTop <= 32; }
  updateButton() { this.latestButton.hidden = this.following || this.atBottom(); }
  jumpToLatest() {
    this.following = true;
    this.viewport.scrollTop = this.viewport.scrollHeight;
    this.lastTop = this.viewport.scrollTop;
    this.updateButton();
  }
  resized() {
    const width = this.viewport.clientWidth || this.width, reflowed = width !== this.width; this.width = width;
    if (this.following) this.jumpToLatest(); else if (reflowed && this.place?.anchors) this.restore(this.place); else this.updateButton();
  }
  capture() {
    // When following, restore() jumps to the end; measuring every message is
    // only needed to preserve an anchor when the reader has scrolled away.
    if (this.following) return { following: true };
    const top = this.viewport.getBoundingClientRect().top;
    const anchors = [...this.viewport.querySelectorAll('[data-message-id]')].map(node => {
      const rect = anchorRect(node);
      return { id: node.dataset.messageId, offset: rect.top - top, bottom: rect.bottom - top };
    }).filter(anchor => anchor.bottom > 0);
    return { following: this.following, scrollTop: this.viewport.scrollTop, anchors };
  }
  restore(saved) {
    if (saved.following) { this.jumpToLatest(); return; }
    this.following = false;
    const nodes = new Map([...this.viewport.querySelectorAll('[data-message-id]')].map(node => [node.dataset.messageId, node]));
    const anchor = saved.anchors.find(item => nodes.has(item.id));
    if (anchor) {
      this.viewport.scrollTop += anchorRect(nodes.get(anchor.id)).top - this.viewport.getBoundingClientRect().top - anchor.offset;
    } else this.viewport.scrollTop = saved.scrollTop;
    this.lastTop = this.viewport.scrollTop; this.place = saved;
    this.updateButton();
  }
  destroy() {
    this.paging?.abort();
    this.observer?.disconnect(); clearTimeout(this.settling);
    this.viewport.removeEventListener('scroll', this.onScroll);
    this.viewport.removeEventListener('click', this.onClick);
    this.viewport.removeEventListener('toggle', this.onToggle, true);
    this.latestButton.removeEventListener('click', this.onLatest);
  }
}

// Inside an expanded tool run the reader's anchor is the visible call. Its summary can anchor only while visible.
const anchorRect = node => (node.run ? node.firstElementChild : node).getBoundingClientRect();

// Older pages end where the live window starts, so polling keeps the newest part current. A Claude subagent's window
// opens with its task, `pinned` above messages that may come long after it.
export function mergeHistory(earlier = [], recent, pinned = false) {
  const task = pinned && recent[0], live = task ? recent.slice(1) : recent;
  const cut = earlier.findIndex(message => message.id === live[0]?.id), ids = new Set(live.map(message => message.id));
  const prefix = (cut < 0 ? earlier : earlier.slice(0, cut)).filter(message => !ids.has(message.id));
  if (task) {
    const at = prefix.findIndex(message => message.id === task.id);
    if (at < 0) prefix.unshift(task); else prefix[at] = task;
  }
  return [...prefix, ...live];
}

// Polling redraws an entry the reader had open. Opening the new copy queues a toggle that is not the reader expanding it.
export function reopen(details, open) {
  details.open = open;
  if (open) details.reopened = true;
}
