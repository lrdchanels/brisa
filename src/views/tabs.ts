// The tab strip: one node per tab, created once and updated in place (tabs repaint often, with
// every chunk of activity), the scrolling title on hover, renaming, reordering by dragging,
// colours per project, duplicating and the context menu.

import { t } from '../i18n';
import { base } from '../lib/paths';
import { platform } from '../platform';
import { byId, S, saveConfig, type Tab, ui } from '../state';
import { el, html } from '../ui/html';
import { ICON_TAB_CLOSE } from '../ui/icons';
import { trayUpdate } from './notify';
import { close, label, launch, ownLabel, projOf, saveSession, select, working } from './terminal';

/** "Ctrl+Shift+" or "⌘", for shortcut hints. */
export const modName = (): string => (S.isMac ? '⌘' : 'Ctrl+Shift+');

/* ---------- marquee ---------- */

let hoverId: number | null = null;
// On hover a long title loops (like a ticker) so it can be read in full: a copy follows the
// text (::after with data-txt) and it moves exactly one cycle, so the jump is not seen.
const MARQUEE_GAP = 32;
const backTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function marquee(box: HTMLElement, on: boolean): void {
  const inner = box.firstElementChild as HTMLElement | null;
  if (!inner) return;
  if (!on) {
    box.dataset.d = '';
    if (!box.classList.contains('run')) return;
    // Slides back to the start from wherever it is, instead of jumping.
    const from = getComputedStyle(inner).transform;
    box.classList.remove('run');
    box.classList.add('back');
    inner.style.transform = from;
    void inner.offsetWidth;
    inner.style.transform = 'translateX(0)';
    // A timer and not transitionend, which never fires if it was already at the start.
    clearTimeout(backTimers.get(box));
    backTimers.set(
      box,
      setTimeout(() => {
        if (box.classList.contains('back')) {
          box.classList.remove('back');
          inner.style.transform = '';
        }
      }, 400),
    );
    return;
  }
  // Back on it during the return: cancelled.
  if (box.classList.contains('back')) {
    box.classList.remove('back');
    inner.style.transform = '';
  }
  // Width of the text alone (without the ::after copy).
  const range = document.createRange();
  range.selectNodeContents(inner);
  const w = Math.ceil(inner.firstChild ? range.getBoundingClientRect().width : 0);
  if (w - box.clientWidth < 4) {
    box.dataset.d = '';
    box.classList.remove('run');
    return;
  }
  const d = w + MARQUEE_GAP;
  // Unchanged text and width: left alone, so the scroll does not jump when the tab repaints.
  if (box.dataset.d === String(d) && inner.dataset.txt === inner.textContent && box.classList.contains('run'))
    return;
  box.dataset.d = String(d);
  inner.dataset.txt = inner.textContent ?? '';
  box.style.setProperty('--d', `${-d}px`);
  box.style.setProperty('--gap', `${MARQUEE_GAP}px`);
  box.style.setProperty('--dur', `${d / 40}s`);
  box.classList.remove('run');
  void box.offsetWidth;
  box.classList.add('run');
}

/* ---------- nodes ---------- */

function tabNode(tab: Tab): HTMLElement {
  if (tab.node) return tab.node;
  const b = el(
    html`<div role="tab"><span class="dot"></span><span class="k"></span><span class="t"><span class="in"></span></span><span class="el"></span><button class="x" aria-label="${t('common.close')}">${ICON_TAB_CLOSE}</button></div>`,
  );
  tab.lbl = b.querySelector<HTMLElement>('.in');
  const box = b.querySelector<HTMLElement>('.t');
  b.onmouseenter = () => {
    hoverId = tab.id;
    if (box) marquee(box, true);
  };
  b.onmouseleave = () => {
    hoverId = null;
    if (box) marquee(box, false);
  };
  b.onclick = (e) => ((e.target as Element).closest('.x') ? close(tab) : select(tab));
  // Middle click closes (mousedown's default is prevented so autoscroll cannot swallow it).
  b.onmousedown = (e) => {
    if (e.button === 1) e.preventDefault();
  };
  b.onauxclick = (e) => {
    if (e.button === 1) close(tab);
  };
  if (box)
    box.ondblclick = (e) => {
      e.stopPropagation();
      rename(tab);
    };
  b.oncontextmenu = (e) => {
    e.preventDefault();
    tabMenu(tab);
  };
  tabDnD(b, tab);
  tab.node = b;
  return b;
}

const setText = (n: Element | null, v: string) => {
  if (n && n.textContent !== v) n.textContent = v;
};

export function paintTab(tab: Tab, i = S.tabs.indexOf(tab)): void {
  const b = tabNode(tab);
  const cls = `tab ${tab === S.active ? 'on' : ''} ${tab.status} ${tab.dead ? 'dead' : ''} ${tab.closeAsk ? 'closing' : ''}`;
  if (b.className !== cls) b.className = cls;
  const title = `${tab.cwd}  (${modName()}${i + 1})`;
  if (b.title !== title) b.title = title;
  // Only what changes is written: tabs repaint often (activity, title).
  setText(b.querySelector('.k'), tab.mode === 'shell' ? '$' : 'cc');
  const text = tab.closeAsk ? t('tabs.closeClaudeWorking') : label(tab);
  if (tab.lbl && tab.lbl.textContent !== text && !tab.renaming) {
    tab.lbl.textContent = text;
    const box = tab.lbl.parentElement;
    if (tab.id === hoverId && box) marquee(box, true);
  }
  // Minutes Claude has been working (from the first one).
  const mins = working(tab) ? Math.floor((Date.now() - tab.since) / 60000) : 0;
  setText(b.querySelector('.el'), mins ? `${mins}m` : '');
  const c = ui().colors[projOf(tab)] ?? '';
  if (b.style.getPropertyValue('--tc') !== c) {
    if (c) b.style.setProperty('--tc', c);
    else b.style.removeProperty('--tc');
  }
}

let badge = -1;

export function renderTabs(): void {
  const box = byId('tabs');
  S.tabs.forEach((tab, i) => {
    paintTab(tab, i);
  });
  // Nodes move only when the order or the number of tabs changed.
  if (box.children.length !== S.tabs.length || S.tabs.some((tab, i) => box.children[i] !== tab.node))
    box.replaceChildren(...S.tabs.map((tab) => tabNode(tab)));
  const ready = S.tabs.filter((tab) => tab.status === 'ready' || tab.status === 'ask').length;
  if (ready !== badge) {
    badge = ready;
    void platform.setBadge(ready ? String(ready) : '').catch(() => {});
  }
  trayUpdate();
}

/* ---------- rename, duplicate, colour ---------- */

export function rename(tab: Tab): void {
  const span = tab.lbl?.closest<HTMLElement>('.t');
  if (!span) return;
  const input = Object.assign(document.createElement('input'), { className: 'tabin', value: ownLabel(tab) });
  let done = false;
  // The tab's node stays: the box goes next to the label, which hides meanwhile.
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    if (save) {
      tab.name = input.value.trim() || null;
      saveSession();
    }
    input.remove();
    span.hidden = false;
    tab.renaming = false;
    renderTabs();
    S.active?.term.focus();
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  };
  input.onblur = () => finish(true);
  input.onclick = (e) => e.stopPropagation();
  tab.renaming = true;
  span.hidden = true;
  span.after(input);
  input.focus();
  input.select();
}

export const duplicate = (tab: Tab): Promise<void> =>
  launch(tab.lastCwd || tab.cwd, tab.mode === 'shell' ? 'shell' : 'claude');

/** The first six are the original ones (saved colours are these hex values); the rest follow the
 *  colour wheel. The values live in tokens.css (--tab-*). */
export const TAB_COLORS = [
  'coral',
  'green',
  'blue',
  'yellow',
  'purple',
  'cyan',
  'red',
  'orange',
  'lime',
  'teal',
  'indigo',
  'pink',
  'gray',
] as const;

const colorName = (n: (typeof TAB_COLORS)[number]): string =>
  ({
    coral: t('common.coral'),
    green: t('common.green'),
    blue: t('common.blue'),
    yellow: t('tabs.yellow'),
    purple: t('tabs.purple'),
    cyan: t('common.cyan'),
    red: t('tabs.red'),
    orange: t('tabs.orange'),
    lime: t('tabs.lime'),
    teal: t('tabs.teal'),
    indigo: t('common.indigo'),
    pink: t('common.pink'),
    gray: t('tabs.gray'),
  })[n];

const cssColor = (n: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(`--tab-${n}`).trim();

function setColor(key: string, c: string | null): void {
  saveConfig((cfg) => {
    if (c) cfg.ui.colors[key] = c;
    else delete cfg.ui.colors[key];
  });
  renderTabs();
}

export function tabMenu(tab: Tab): void {
  const key = projOf(tab);
  const current = ui().colors[key];
  void platform
    .popupMenu([
      { text: t('tabs.rename'), action: () => rename(tab) },
      { text: t('tabs.duplicate'), action: () => void duplicate(tab) },
      {
        text: t('tabs.color', { name: base(key) }),
        items: [
          ...TAB_COLORS.map((n) => {
            const c = cssColor(n);
            return { text: colorName(n), checked: current === c, action: () => setColor(key, c) };
          }),
          { separator: true as const },
          { text: t('tabs.noColor'), action: () => setColor(key, null) },
        ],
      },
      { separator: true },
      { text: t('common.close'), action: () => close(tab) },
    ])
    .catch(() => {});
}

const DND = 'application/x-brisa-tab';

function tabDnD(b: HTMLElement, tab: Tab): void {
  b.draggable = true;
  b.ondragstart = (e) => {
    e.dataTransfer?.setData(DND, String(tab.id));
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  };
  b.ondragover = (e) => {
    if (e.dataTransfer?.types.includes(DND)) {
      e.preventDefault();
      b.classList.add('over');
    }
  };
  b.ondragleave = () => b.classList.remove('over');
  b.ondrop = (e) => {
    e.preventDefault();
    b.classList.remove('over');
    const from = S.tabs.findIndex((x) => x.id === Number(e.dataTransfer?.getData(DND)));
    if (from < 0 || S.tabs[from] === tab) return; // dropping a tab on itself does not move it
    const [moved] = S.tabs.splice(from, 1);
    if (!moved) return;
    S.tabs.splice(S.tabs.indexOf(tab) + (from <= S.tabs.indexOf(tab) ? 1 : 0), 0, moved);
    renderTabs();
    saveSession();
  };
}
