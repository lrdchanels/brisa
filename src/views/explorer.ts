// The file explorer: the project's tree with icons and git state, ignored files dimmed, files
// Claude edited marked, filtering, and @ to mention a file to Claude. In git the file list comes
// from `git ls-files` plus the status; ignored folders (node_modules, vendor…) and every folder
// outside git are read one level at a time when unfolded.

import { t } from '../i18n';
import { type FileMark, fileMarks, folderMarks } from '../lib/git';
import { iconName } from '../lib/icons';
import { IMG } from '../lib/links';
import { base, normP, trim } from '../lib/paths';
import { platform } from '../platform';
import { byId, S, saveConfig, ui } from '../state';
import { el, html } from '../ui/html';
import { icon } from '../ui/icons';
import { toast } from '../ui/toast';
import { G, gitRefresh, repo, run, showDiff } from './git';
import { hidePeek, showPeek } from './links';
import { raw } from './terminal';
import { viewFile } from './viewer';

export const FX = {
  open: false,
  root: '',
  files: [] as string[],
  ver: 0,
  key: '',
  dirs: new Set<string>(),
  sel: '',
  sig: '',
  at: 0,
  first: null as string | null,
  /** What git ignores: loose files, and folders (not walked). */
  ign: new Set<string>(),
  ignDirs: [] as string[],
  lazyFiles: new Set<string>(),
  lazyDirs: new Set<string>(),
  lazyLoaded: new Set<string>(),
  /** Outside git every folder is read on unfolding. */
  allLazy: false,
  tracked: [] as string[],
  lsKey: '',
  lsAt: 0,
  /** A tab's saved explorer state, applied when its folder loads. */
  keep: null as { root: string; dirs: Set<string>; sel: string; top: number | null } | null,
};

const inIgn = (p: string) => FX.ignDirs.some((d) => `${p}/`.startsWith(d));
const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });
const MARK: Record<string, string> = { new: 'U', mod: 'M', del: 'D' };

/* ---------- icons ---------- */

// The SVGs are in public/icons.json (~200 KB): loaded when the explorer first opens and turned
// into data: URLs the first time each is used.
let svgs: Record<string, string> | null = null;
let iconsReq: Promise<void> | null = null;
export const loadIcons = (): Promise<void> => {
  iconsReq ??= fetch('/icons.json')
    .then((r) => r.json())
    .catch(() => ({}))
    .then((j: Record<string, string>) => {
      svgs = j;
    });
  return iconsReq;
};
export const iconsLoaded = (): boolean => !!svgs;
const iconCache: Record<string, string> = {};
const iconSrc = (i: string) => {
  if (!svgs) return '';
  iconCache[i] ??=
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgs[i] ?? svgs.file ?? '<svg xmlns="http://www.w3.org/2000/svg"/>')}`;
  return iconCache[i];
};
export const iconFor = (name: string, isDir: boolean, open = false): string =>
  iconSrc(iconName(name, isDir, open));

/* ---------- loading ---------- */

export async function loadFiles(force = false): Promise<void> {
  const st = G.st;
  const root = st?.none ? st.cwd : st?.root;
  if ((!FX.open && !force) || !root || !st) return;
  if (FX.open && !svgs) {
    await loadIcons();
    FX.sig = '';
  }
  let files: string[];
  if (!st.none) {
    // In git, tracked files only change with a commit, a branch switch… (the oid changes); new,
    // added and deleted ones come with the status, so editing does not rerun `ls-files`.
    const lsKey = `${root}\0${st.oid}`;
    if (force || lsKey !== FX.lsKey || Date.now() - FX.lsAt > 120000) {
      const r = await run('git', ['-c', 'core.quotepath=off', 'ls-files', '-z', '--cached'], root, 15000);
      FX.tracked = r.out.split('\0').filter(Boolean);
      FX.lsKey = lsKey;
      FX.lsAt = Date.now();
    }
    files = [
      ...FX.tracked,
      ...st.untracked.map((f) => f.path),
      ...st.staged.map((f) => f.path),
      ...st.changed.filter((f) => f.s === 'D').map((f) => f.path),
    ];
    // Plus what .gitignore ignores (shown dimmed): loose files and unwalked folders (they change
    // little: on open, with ↻ and every minute).
    if (force || root !== FX.root || Date.now() - FX.at > 60000) {
      const ig = await run(
        'git',
        [
          '-c',
          'core.quotepath=off',
          'ls-files',
          '-z',
          '--others',
          '--ignored',
          '--exclude-standard',
          '--directory',
        ],
        root,
        15000,
      );
      const parts = ig.out.split('\0').filter(Boolean);
      FX.ignDirs = parts.filter((p) => p.endsWith('/'));
      FX.ign = new Set(parts.filter((p) => !p.endsWith('/')));
      if (force || root !== FX.root) {
        FX.lazyFiles.clear();
        FX.lazyDirs.clear();
        FX.lazyLoaded.clear();
      }
      FX.at = Date.now();
    }
    files.push(...FX.ign, ...FX.lazyFiles);
  } else {
    // Outside git there is no file list: the folder is read level by level as it unfolds.
    if (!force && root === FX.root) return renderFiles();
    FX.lazyFiles.clear();
    FX.lazyDirs.clear();
    FX.lazyLoaded.clear();
    await loadLazy('', root);
    files = [...FX.lazyFiles];
  }
  if (st !== G.st) return;
  // Another folder: what was unfolded belonged to the previous one, unless the tab kept its own.
  if (root !== FX.root) {
    const k = FX.keep?.root === root ? FX.keep : null;
    FX.dirs = k ? k.dirs : new Set();
    FX.sel = k ? k.sel : '';
  }
  FX.root = root;
  FX.allLazy = !!st.none;
  if (st.none) {
    FX.ign.clear();
    FX.ignDirs = [];
  }
  // Unfolded folders read on opening (ignored or outside git) and not read yet.
  for (const d of FX.dirs) if ((FX.allLazy || inIgn(d)) && !FX.lazyLoaded.has(d)) await loadLazy(d);
  if (st !== G.st) return;
  // The list only changes with what forms it: not rebuilt (or compared whole) every refresh.
  const key = [root, FX.lsKey, FX.lsAt, st.none ? '' : st.raw, FX.at, FX.lazyFiles.size].join('\0');
  if (force || key !== FX.key) {
    FX.key = key;
    FX.files = [...new Set([...files, ...FX.lazyFiles])];
    FX.ver++;
  }
  renderFiles();
}

/** A folder's contents (ignored, or any outside git), one level, on unfolding; '' is the root. */
async function loadLazy(p: string, root = FX.root): Promise<void> {
  FX.lazyLoaded.add(p);
  for (const e of await platform.fs.readdir(p ? `${root}/${p}` : root).catch(() => [])) {
    if (e.name === '.git') continue;
    const r = p ? `${p}/${e.name}` : e.name;
    if (e.isDirectory) FX.lazyDirs.add(r);
    else FX.lazyFiles.add(r);
  }
  FX.files = [...new Set([...FX.files, ...FX.lazyFiles])];
  FX.ver++;
}

export function fileStatus(): Record<string, FileMark> {
  const st = repo();
  return st ? fileMarks(st) : {};
}

/* ---------- painting ---------- */

const lh = (text: string) => el(html`<p class="lh">${text}</p>`);

export function renderFiles(): void {
  const panel = byId('files');
  panel.hidden = !FX.open || !S.active;
  byId('filesbtn').classList.toggle('on', FX.open);
  if (panel.hidden) return;
  const st = G.st;
  const root = (st?.none ? st.cwd : st?.root) ?? '';
  const words = byId<HTMLInputElement>('fq').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const sm = fileStatus();
  // Files Claude edited in this tab's session.
  const rootN = `${normP(root, S.plat)}/`;
  const touched = new Set(
    [...(S.active?.touched ?? [])].filter((a) => a.startsWith(rootN)).map((a) => a.slice(rootN.length)),
  );
  const sig = [
    root,
    FX.root,
    words.join(' '),
    FX.sel,
    [...FX.dirs].join('|'),
    FX.ver,
    FX.ignDirs.join('|'),
    FX.lazyDirs.size,
    JSON.stringify(sm),
    [...touched].join('|'),
    !!svgs,
  ].join('\0');
  if (sig === FX.sig) return;
  FX.sig = sig;
  const box = byId('ftree');
  if (!root || root !== FX.root) {
    box.replaceChildren(lh(t('common.loading')));
    return;
  }
  const list = words.length
    ? FX.files.filter((p) => words.every((w) => p.toLowerCase().includes(w))).slice(0, 500)
    : FX.files;
  const dirSt = folderMarks(sm);
  interface Node {
    d: Record<string, Node>;
    f: string[];
  }
  const tree: Node = { d: {}, f: [] };
  for (const p of list) {
    let n = tree;
    for (const part of p.split('/').slice(0, -1)) {
      n.d[part] ??= { d: {}, f: [] };
      n = n.d[part];
    }
    n.f.push(p);
  }
  // Ignored or unread folders show even though their contents are unknown.
  if (!words.length)
    for (const d of [...FX.ignDirs.map((d) => d.slice(0, -1)), ...FX.lazyDirs]) {
      let n = tree;
      for (const part of d.split('/')) {
        n.d[part] ??= { d: {}, f: [] };
        n = n.d[part];
      }
    }
  const out: HTMLElement[] = [];
  FX.first = null;
  const add = (n: Node, prefix: string, lv: number) => {
    for (const name of Object.keys(n.d).sort(byName)) {
      const path = prefix + name;
      const open = words.length > 0 || FX.dirs.has(path);
      out.push(fileNode(name, path, lv, true, open, dirSt[path] ?? (inIgn(path) ? 'ign' : '')));
      const sub = n.d[name];
      if (open && sub) add(sub, `${path}/`, lv + 1);
    }
    for (const p of n.f.sort(byName)) {
      FX.first ??= p;
      const node = fileNode(base(p), p, lv, false, false, sm[p] ?? (FX.ign.has(p) || inIgn(p) ? 'ign' : ''));
      if (touched.has(normP(p, S.plat))) {
        node.classList.add('touched');
        const nm = node.querySelector<HTMLElement>('.nm');
        if (nm) nm.title += `\n${t('explorer.editedClaudeSession')}`;
      }
      out.push(node);
    }
  };
  add(tree, '', 0);
  if (!out.length) out.push(lh(words.length ? t('common.noResults') : t('explorer.emptyFolder')));
  box.replaceChildren(...out);
  // The scroll the explorer had in this tab, once its folder is painted (restoreView).
  if (FX.keep?.root === FX.root && FX.keep.top != null) {
    box.scrollTop = FX.keep.top;
    FX.keep.top = null;
  }
}

function fileNode(
  name: string,
  path: string,
  lv: number,
  isDir: boolean,
  open: boolean,
  cls = '',
): HTMLElement {
  const title = isDir ? path : `${path}\n${t('explorer.clickViewDoubleClick')}`;
  const r = el(
    html`<div class="fr ${isDir ? 'dir' : ''} ${cls} ${path === FX.sel ? 'sel' : ''}"><span class="ic">${isDir ? icon(open ? 'down' : 'right', 12) : ''}</span><button class="nm" title="${title}"><img src="${iconFor(name, isDir, open)}" alt="" loading="lazy">${name}</button><b class="st">${isDir ? '' : (MARK[cls] ?? '')}</b><button class="at" title="${t('explorer.mentionClaude')}">@</button></div>`,
  );
  r.style.setProperty('--lv', String(lv));
  const nm = r.querySelector<HTMLElement>('.nm');
  const at = r.querySelector<HTMLButtonElement>('.at');
  if (!nm || !at) return r;
  nm.onclick = () => void (isDir ? toggleDir(path) : openFile(path, cls));
  if (!isDir) nm.ondblclick = () => void platform.openPath(`${FX.root}/${path}`).catch(() => {});
  if (!isDir && IMG.test(path)) {
    nm.onmouseenter = (e) => void showPeek(`${FX.root}/${path}`, e);
    nm.onmouseleave = hidePeek;
  }
  // For deletions @ is useless, but it keeps its slot so the D/U/M letters line up.
  if (cls === 'del') {
    at.style.visibility = 'hidden';
    at.disabled = true;
  } else {
    at.onclick = () => mention(path);
    r.oncontextmenu = (e) => {
      e.preventDefault();
      void platform
        .popupMenu([{ text: t('explorer.moveToTrash'), action: () => void trashEntry(path) }])
        .catch(() => {});
    };
  }
  return r;
}

/** Right click → to the recycle bin (recoverable, so no extra confirmation). */
async function trashEntry(path: string): Promise<void> {
  try {
    await platform.fs.trash(`${FX.root}/${path}`);
  } catch (e) {
    const error = String((e as { message?: unknown })?.message ?? e);
    return toast(t('explorer.couldntDelete', { name: base(path), error }), 'error');
  }
  const gone = (p: string) => p === path || p.startsWith(`${path}/`);
  if (gone(FX.sel)) FX.sel = '';
  for (const d of [...FX.dirs]) if (gone(d)) FX.dirs.delete(d);
  await loadFiles(true);
  void gitRefresh();
}

async function toggleDir(p: string): Promise<void> {
  if (FX.dirs.has(p)) FX.dirs.delete(p);
  else {
    FX.dirs.add(p);
    if ((FX.allLazy || inIgn(p)) && !FX.lazyLoaded.has(p)) await loadLazy(p);
  }
  renderFiles();
}

/** With changes, the diff; without, the file's contents. */
export async function openFile(path: string, cls: string): Promise<void> {
  void reveal(path);
  addRecent(path);
  const st = repo();
  if (st && cls) {
    const f = st.untracked.find((x) => x.path === path);
    if (f) return showDiff(f, 'new');
    const c = st.changed.find((x) => x.path === path);
    if (c) return showDiff(c, 'changed');
    const s = st.staged.find((x) => x.path === path);
    if (s) return showDiff(s, 'staged');
  }
  return viewFile(`${FX.root}/${path}`, 0, path);
}

/** Unfolds the folders holding the file, selects it and scrolls it into view. */
export async function reveal(path: string): Promise<void> {
  for (let i = path.indexOf('/'); i > 0; i = path.indexOf('/', i + 1)) {
    const d = path.slice(0, i);
    FX.dirs.add(d);
    if ((FX.allLazy || inIgn(d)) && !FX.lazyLoaded.has(d)) await loadLazy(d);
  }
  FX.sel = path;
  renderFiles();
  document.querySelector('#ftree .fr.sel')?.scrollIntoView({ block: 'nearest' });
}

/** An absolute path from the terminal → shown in the explorer (opened if closed). False when it is
 *  outside the project the explorer shows. */
export async function revealAbs(abs: string): Promise<boolean> {
  if (!FX.open) toggleFiles(true);
  await loadFiles(true);
  const rootN = `${normP(FX.root || '', S.plat)}/`;
  const p = normP(abs, S.plat);
  if (!FX.root || !p.startsWith(rootN)) return false;
  // From the original path: normP lower-cases on Windows, and the tree keeps the real case.
  await reveal(abs.replace(/\\/g, '/').slice(rootN.length));
  return true;
}

/** Last files opened per project, first in Open file. */
function addRecent(path: string): void {
  const root = FX.root;
  saveConfig((c) => {
    const list = (c.ui.recentFiles[root] ?? []).filter((p) => p !== path);
    c.ui.recentFiles[root] = [path, ...list].slice(0, 15);
  });
}

/** @path: Claude Code adds the file as context. */
function mention(path: string): void {
  const cwd = trim(S.active?.lastCwd || S.active?.cwd || '');
  const abs = `${FX.root}/${path}`;
  const rel = abs.startsWith(`${cwd}/`) ? abs.slice(cwd.length + 1) : abs;
  raw(`@${/\s/.test(rel) ? `"${rel}"` : rel} `);
}

export function toggleFiles(on = !FX.open): void {
  FX.open = on;
  saveConfig((c) => {
    c.ui.filesOpen = on;
  });
  FX.sig = '';
  renderFiles();
  // With the panels closed the status does not list file by file: a full one is needed.
  if (on) {
    const st = repo();
    void (st?.partial ? gitRefresh() : Promise.resolve()).then(() => loadFiles(true));
    byId('fq').focus();
  }
}

/** The project's files (not git-ignored ones), for Open file; recent ones first. */
export async function fileItems(): Promise<
  { group: string; label: string; hint: string; run: () => void }[]
> {
  const st = G.st;
  const root = st?.none ? st.cwd : st?.root;
  if (!root) return [];
  // With the panels closed the status groups new files by folder: here they are needed one by one.
  if (repo()?.partial) {
    G.wantAll = true;
    await gitRefresh();
    await loadFiles(true);
  } else if (FX.root !== root || !FX.files.length) await loadFiles(true);
  const sm = fileStatus();
  const recent = (ui().recentFiles[FX.root] ?? []).filter((p) => FX.files.includes(p));
  const item = (p: string, group: string) => ({
    group,
    label: base(p),
    hint: p,
    run: () => void openFile(p, sm[p] ?? ''),
  });
  return [
    ...recent.map((p) => item(p, t('common.recent'))),
    ...FX.files
      .filter((p) => !FX.ign.has(p) && !inIgn(p) && !recent.includes(p))
      .map((p) => item(p, t('common.files'))),
  ];
}

export function initExplorer(): void {
  FX.open = ui().filesOpen;
  byId('filesbtn').onclick = () => toggleFiles();
  const fq = byId<HTMLInputElement>('fq');
  fq.addEventListener('input', renderFiles);
  fq.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      if (fq.value) {
        fq.value = '';
        renderFiles();
      } else S.active?.term.focus();
    }
    if (e.key === 'Enter' && FX.first) void openFile(FX.first, fileStatus()[FX.first] ?? '');
  });
  byId('fcol').onclick = () => {
    FX.dirs.clear();
    fq.value = '';
    renderFiles();
  };
  byId('fref').onclick = () => void loadFiles(true);
}
