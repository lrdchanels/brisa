// The viewer: tabs of diffs, files, task changes and Claude's reviews next to the terminal.
// Each tab (`ViewDoc`) keeps its name, what was last painted and its scroll, so switching tabs
// repaints without asking again. Files can be dropped on it; markdown shows formatted; the open
// file reloads when it changes on disk (Rust watches it).

import { t } from '../i18n';
import { balanceLines, diffClass, highlightDiff, langOf } from '../lib/highlight';
import { base, normP } from '../lib/paths';
import { platform } from '../platform';
import { byId, S, saveConfig, type Tab, ui } from '../state';
import { el, html } from '../ui/html';
import { icon } from '../ui/icons';
import { type ViewerLibs, viewerLibs } from '../ui/libs';
import { FX, iconFor, iconsLoaded, reveal } from './explorer';
import { renderGit, repo } from './git';
import { fixReview } from './tasks';

export interface ViewResult {
  out?: string;
  err?: string;
}

export type ViewKind = 'staged' | 'changed' | 'new' | 'commit' | 'task' | 'review' | 'view';

export interface ViewDoc {
  path: string;
  kind: ViewKind;
  /** Tab title. */
  name?: string;
  /** Absolute path of a file that can be watched and reloaded. */
  abs?: string;
  root?: string;
  hash?: string;
  /** Line to mark and centre (path:line links). */
  line?: number;
  /** Identity when kind + path is not enough (dropped files, reviews). */
  key?: string;
  reopen?: () => Promise<void>;
  /** What was last painted, and whether it is a plain file (not a diff). */
  res?: [ViewResult, boolean];
  top?: number;
  /** Reviews: the final text, the task reviewed (or the tab whose changes they were). */
  review?: string;
  target?: { w: { path: string; branch: string }; main: { path: string; branch: string } } | null;
  tab?: Tab | null;
}

export const V = {
  vt: [] as ViewDoc[],
  diff: null as ViewDoc | null,
  /** The text shown (for copying and the markdown toggle). */
  text: '',
  dragShown: false,
};

const VMAX = 12;
/** Viewer tabs that come from the git panel (they close with it). */
export const GIT_KINDS: ViewKind[] = ['staged', 'changed', 'new', 'commit', 'task'];
const viewKey = (d: ViewDoc) => d.key ?? `${d.kind}\0${normP(d.abs || d.path, S.plat)}\0${d.hash ?? ''}`;
const pre = () => byId('gdp');

let libs: ViewerLibs | null = null;
/** highlight.js, marked and DOMPurify load apart (not needed to start); until then no highlighting. */
export const loadViewer = (): Promise<void> =>
  viewerLibs().then((l) => {
    libs = l;
  });

/* ---------- tabs ---------- */

/** Opens `d` in its tab: if already open (same key) it replaces it in place; else a new one. */
export function openView(d: ViewDoc, name: string): ViewDoc {
  d.name = name;
  const i = V.vt.findIndex((x) => viewKey(x) === viewKey(d));
  const old = i >= 0 ? V.vt[i] : undefined;
  const prev = V.diff;
  // Reopening shows what it had (and where it was) while the new content arrives.
  if (old) {
    V.vt[i] = d;
    d.res = old.res;
    d.top = old.top;
  } else {
    V.vt.push(d);
    if (V.vt.length > VMAX) V.vt.shift();
  }
  if (prev && prev !== old && V.vt.includes(prev)) prev.top = pre().scrollTop;
  V.diff = d;
  byId('gdiff').hidden = false;
  byId('gdn').textContent = name;
  hideDrop();
  if (prev !== old || !prev) {
    resetFind();
    paintDiff(...(d.res ?? [{ out: t('common.loading') }, true]), d);
    pre().scrollTop = d.top ?? 0;
  }
  renderViewTabs();
  return d;
}

export function activateView(d: ViewDoc, reload = true): void {
  if (V.diff && V.diff !== d && V.vt.includes(V.diff)) V.diff.top = pre().scrollTop;
  V.diff = d;
  byId('gdiff').hidden = false;
  byId('gdn').textContent = d.name ?? '';
  resetFind();
  paintDiff(...(d.res ?? [{ out: t('common.loading') }, true]), d);
  pre().scrollTop = d.top ?? 0;
  renderViewTabs();
  syncWatch();
  // Only the active tab's file is watched: this one may have changed meanwhile.
  if (reload && d.reopen && d.res) void reloadViewer();
}

export function closeView(d: ViewDoc | null = V.diff): void {
  if (!d) return;
  const i = V.vt.indexOf(d);
  if (i < 0) return;
  V.vt.splice(i, 1);
  if (V.diff !== d) {
    renderViewTabs();
    return;
  }
  const next = V.vt[Math.min(i, V.vt.length - 1)];
  if (next) activateView(next);
  else closeDiff();
}

/** Closes every viewer tab. */
export function closeDiff(): void {
  V.vt = [];
  V.diff = null;
  byId('gdiff').hidden = true;
  renderViewTabs();
  syncWatch();
}

export const closeViews = (keep: (d: ViewDoc) => boolean): void => {
  for (const d of V.vt.filter((x) => !keep(x))) closeView(d);
};

function renderViewTabs(): void {
  const bar = byId('gdt');
  bar.hidden = !V.vt.length;
  if (bar.hidden) {
    bar.replaceChildren();
    return;
  }
  bar.replaceChildren(
    ...V.vt.map((d) => {
      const file = !['task', 'review'].includes(d.kind);
      const img = file && iconsLoaded() ? iconFor(base(d.path), false) : '';
      const b = el(
        html`<div class="vt${d === V.diff ? ' on' : ''}" title="${d.name ?? ''}">${img ? html`<img alt="" src="${img}">` : ''}<span>${file ? base(d.path) : (d.name ?? '')}</span><button class="x" title="${t('common.closeTab')}" aria-label="${t('common.closeTab')}">${icon('x', 12)}</button></div>`,
      );
      b.onclick = (e) =>
        (e.target as Element).closest('.x') ? closeView(d) : d !== V.diff && activateView(d);
      // Middle click closes. Its mousedown default (autoscroll) is prevented: otherwise Chromium may
      // start autoscrolling and never fire auxclick (it happened with a single tab).
      b.onmousedown = (e) => {
        if (e.button === 1) e.preventDefault();
      };
      b.onauxclick = (e) => {
        if (e.button === 1) {
          e.preventDefault();
          closeView(d);
        }
      };
      return b;
    }),
  );
  bar.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/* ---------- painting ---------- */

const hl = (code: string, language: string): string[] =>
  libs ? balanceLines(libs.hljs.highlight(code, { language, ignoreIllegals: true }).value) : [];

/** Paints `d`'s result; if it is not the active tab it is kept and painted on activation. */
export function paintDiff(r: ViewResult, plain: boolean, d0: ViewDoc | null = V.diff): void {
  if (d0) d0.res = [r, plain];
  if (d0 !== V.diff || !d0) return;
  const box = pre();
  // Without the viewer's libraries yet: painted plain and repainted when they arrive (once).
  if (!libs)
    void loadViewer().then(() => {
      if (V.diff === d0 && d0.res?.[0] === r && !byId('gdiff').hidden) paintDiff(r, plain, d0);
    });
  V.text = r.out ?? '';
  byId('gdcp').hidden = !V.text;
  byId('gdfix').hidden = !d0.review;
  // Markdown can show formatted (unless it was opened to go to a line).
  const md = plain && !!r.out && /\.(md|markdown)$/i.test(d0.path) && !!libs;
  const mdView = ui().mdView;
  byId('gdmd').hidden = !md;
  byId('gdmd').textContent = mdView ? t('common.text') : t('viewer.formatted');
  if (md && libs && (mdView || d0.kind === 'review') && !d0.line) {
    const div = Object.assign(document.createElement('div'), { className: 'md' });
    // Sanitised by DOMPurify: Markdown from files and reviews is untrusted.
    div.innerHTML = libs.DOMPurify.sanitize(libs.marked.parse(V.text, { async: false }));
    box.classList.remove('num');
    box.replaceChildren(div);
  } else {
    const lines = (r.out || r.err || (plain ? t('viewer.empty') : t('viewer.noTextDifferences')))
      .split('\n')
      .slice(0, 3000);
    const lang =
      r.out && V.text.length < 5e5 && libs ? langOf(d0.path, (l) => !!libs?.hljs.getLanguage(l)) : null;
    let marked: (string | undefined)[] | null = null;
    if (lang && plain) marked = hl(lines.join('\n'), lang);
    else if (lang) marked = highlightDiff(lines, (code) => hl(code, lang));
    box.replaceChildren(
      ...lines.map((l, i) => {
        const div = document.createElement('div');
        div.className = plain ? '' : diffClass(l);
        const h = marked?.[i];
        // Highlighted by highlight.js, which escapes the code it is given.
        if (h && l) div.innerHTML = h;
        else div.textContent = l || ' ';
        return div;
      }),
    );
    box.classList.toggle('num', !!(plain && r.out));
    // Opened to go to a line (file:line link): marked and centred.
    const line = plain && d0.line ? box.children[d0.line - 1] : null;
    if (line) {
      line.classList.add('hl');
      line.scrollIntoView({ block: 'center' });
    }
  }
  // Marks the open file in the git panel (only needed for diffs from its lists).
  if (['staged', 'changed', 'new', 'commit'].includes(d0.kind)) renderGit();
  syncWatch();
}

/* ---------- files ---------- */

/** A text file's contents, or why it cannot be shown. */
export async function readText(p: string): Promise<[string] | [null, string]> {
  try {
    const st = await platform.fs.stat(p);
    if (!st.isFile) return [null, t('viewer.notFile')];
    if (st.size > 1e6) return [null, t('viewer.fileTooLargeDisplay')];
    const tab = await platform.fs.readText(p);
    return tab.includes('\0') ? [null, t('viewer.binaryFile')] : [tab];
  } catch (e) {
    return [null, String((e as { message?: unknown })?.message ?? e)];
  }
}

/** Shows a file and, if given, marks and centres a line. */
export async function viewFile(abs: string, line: number, name = abs): Promise<void> {
  const d = openView({ path: abs, kind: 'view', line, abs, reopen: () => viewFile(abs, 0, name) }, name);
  const rootN = `${normP(FX.root || '', S.plat)}/`;
  if (FX.root && normP(abs, S.plat).startsWith(rootN))
    void reveal(abs.slice(rootN.length).replace(/\\/g, '/'));
  const [text, err] = await readText(abs);
  paintDiff(text == null ? { err } : { out: text }, true, d);
}

/** The file open in the viewer changed (Claude edited it): reloaded keeping the scroll. */
export async function reloadViewer(): Promise<void> {
  const d = V.diff;
  if (!d?.reopen || byId('gdiff').hidden) return;
  const top = pre().scrollTop;
  await d.reopen();
  pre().scrollTop = top;
  if (VF.q) viewFind(0);
}

// What Rust watches: the viewer's file (if it can reload) and the active project's root.
let watching = '';
export function syncWatch(): void {
  const gdiff = document.getElementById('gdiff');
  const viewer = V.diff?.reopen && gdiff && !gdiff.hidden ? (V.diff.abs ?? '') : '';
  const project = S.plat === 'linux' ? '' : (repo()?.root ?? '');
  const key = `${viewer}\0${project}`;
  if (key === watching) return;
  watching = key;
  platform.watch(viewer, project).catch(() => {
    watching = '';
  });
}

/* ---------- dropping files ---------- */

let dropSeq = 0;

/** Dropped on the viewer (or with Shift on the terminal): each file in its own tab. */
export async function viewDropped(f: File): Promise<void> {
  const d = openView({ path: f.name, kind: 'view', key: `drop${++dropSeq}` }, f.name);
  if (f.size > 1e6) return paintDiff({ err: t('viewer.fileTooLargeDisplay') }, true, d);
  const tab = await f.text().catch(() => null);
  paintDiff(
    tab == null
      ? { err: t('viewer.couldntReadFile') }
      : tab.includes('\0')
        ? { err: t('viewer.binaryFile') }
        : { out: tab },
    true,
    d,
  );
}

export function hideDrop(): void {
  byId('gddrop').hidden = true;
  byId('gdiff').classList.remove('see');
  V.dragShown = false;
}

/* ---------- search in the viewer ---------- */

// By lines; in formatted markdown, by blocks.
const VF = { q: '', hits: [] as Element[], i: 0 };

function resetFind(): void {
  byId('gdf').hidden = true;
  byId('gdfn').textContent = '';
  VF.q = '';
}

function viewFind(step: number): void {
  const box = pre();
  const q = VF.q.toLowerCase();
  for (const e of box.querySelectorAll('.fm')) e.classList.remove('fm', 'fc');
  const items = [...(box.querySelector('.md')?.children ?? box.children)];
  VF.hits = q ? items.filter((e) => (e.textContent ?? '').toLowerCase().includes(q)) : [];
  VF.i = VF.hits.length ? (VF.i + step + VF.hits.length) % VF.hits.length : 0;
  VF.hits.forEach((e, i) => {
    e.classList.add('fm', ...(i === VF.i ? ['fc'] : []));
  });
  VF.hits[VF.i]?.scrollIntoView({ block: 'center' });
  byId('gdfn').textContent = q ? (VF.hits.length ? `${VF.i + 1}/${VF.hits.length}` : '0') : '';
}

export function openViewFind(): void {
  const box = byId<HTMLInputElement>('gdf');
  box.hidden = false;
  const sel = getSelection()?.toString() ?? '';
  if (sel && !sel.includes('\n')) box.value = sel;
  box.focus();
  box.select();
  VF.q = box.value;
  VF.i = 0;
  viewFind(0);
}

function closeViewFind(): void {
  resetFind();
  viewFind(0);
  pre().focus();
}

/* ---------- start ---------- */

export function initViewer(): void {
  const gdf = byId<HTMLInputElement>('gdf');
  gdf.addEventListener('input', () => {
    VF.q = gdf.value;
    VF.i = 0;
    viewFind(0);
  });
  gdf.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      viewFind(e.shiftKey ? -1 : 1);
    }
    if (e.key === 'Escape') closeViewFind();
  });
  byId('gdmd').onclick = () => {
    saveConfig((c) => {
      c.ui.mdView = !c.ui.mdView;
    });
    if (V.diff) V.diff.line = 0;
    paintDiff({ out: V.text }, true);
  };
  // Markdown links open in the browser, not inside Brisa.
  pre().addEventListener('click', (e) => {
    const a = (e.target as Element).closest('.md a[href]');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') ?? '';
    // Review links: #open=path:line, relative to the folder reviewed.
    const m = href.match(/^#open=(.+?)(?::(\d+))?$/);
    if (m?.[1]) {
      const p = decodeURIComponent(m[1]);
      void viewFile(`${V.diff?.root || repo()?.root}/${p}`, Number(m[2]) || 0, p);
    } else if (/^https?:/.test(href)) void platform.openUrl(href).catch(() => {});
  });
  byId('gdfix').onclick = () => void fixReview();
  byId('gdcp').onclick = async (e) => {
    const b = e.currentTarget as HTMLElement;
    b.textContent = await navigator.clipboard.writeText(V.text).then(
      () => t('viewer.copied'),
      () => t('common.error'),
    );
    setTimeout(() => {
      b.textContent = t('common.copy');
    }, 1200);
  };
  // Esc in the viewer closes the tab; after the last one, back to the terminal.
  byId('gdiff').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || (e.target as HTMLElement).id === 'gdf') return;
    e.preventDefault();
    closeView();
    if (V.vt.length) pre().focus();
    else S.active?.term.focus();
  });
  // In the viewer: Ctrl/Cmd+A selects only the file and Ctrl/Cmd+F searches in it.
  pre().addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (!(e.ctrlKey || e.metaKey) || !['a', 'f'].includes(k)) return;
    e.preventDefault();
    e.stopPropagation();
    if (k === 'f') openViewFind();
    else getSelection()?.selectAllChildren(e.currentTarget as Node);
  });
  platform.on('viewer', () => void reloadViewer());
}
