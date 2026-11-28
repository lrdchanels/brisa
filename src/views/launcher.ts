// The launcher (New session, Ctrl+Shift+T / ⌘T): a folder browser with recents. Enter resumes the
// folder's conversation, Ctrl+Enter starts a new one, Shift+Enter opens a shell.

import { t } from '../i18n';
import { errorKind } from '../lib/errors';
import { parent, split, trim } from '../lib/paths';
import { platform } from '../platform';
import { byId, S, saveConfig, ui } from '../state';
import { el, html } from '../ui/html';
import { toast } from '../ui/toast';
import { askNotif } from './notify';
import { type LaunchMode, launch } from './terminal';

interface Row {
  path: string;
  label: string;
  kind: 'rec' | 'dir' | 'up';
}

let rows: Row[] = [];
let sel = -1;
let cache: Record<string, Promise<string[] | null>> = {};
let timer: ReturnType<typeof setTimeout> | undefined;

const dirIn = () => byId<HTMLInputElement>('dir');
const target = () => (sel >= 0 ? (rows[sel]?.path ?? dirIn().value) : dirIn().value);
const lh = (text: string) => el(html`<p class="lh">${text}</p>`);

function listDir(dir: string): Promise<string[] | null> {
  cache[dir] ??= platform.fs
    .readdir(dir)
    .then((es) =>
      es
        .filter((e) => e.isDirectory || e.isSymbolicLink)
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b)),
    )
    .catch(() => null);
  return cache[dir];
}

/** Bumped by go(): a listing still in flight must not overwrite go()'s error. */
let goSeq = 0;

async function refresh(): Promise<void> {
  const seq = goSeq;
  const v = dirIn().value;
  const [dir, q] = split(v === '~' ? '~/' : v);
  const ql = q.toLowerCase();
  const names = await listDir(dir);
  if (dirIn().value !== v || seq !== goSeq) return;
  byId('err').textContent = names ? '' : t('launcher.cantRead', { dir });
  const rec: Row[] = ui()
    .recents.filter((r) => r.toLowerCase().includes(ql))
    .slice(0, 4)
    .map((r) => ({ path: r, label: r, kind: 'rec' }));
  const dirs: Row[] = (names ?? [])
    .filter((n) => (ql ? n.toLowerCase().includes(ql) : !n.startsWith('.')))
    .sort((a, b) => Number(b.toLowerCase().startsWith(ql)) - Number(a.toLowerCase().startsWith(ql)))
    .map((n) => ({ path: dir + n, label: `${n}/`, kind: 'dir' }));
  const up: Row[] =
    !q && parent(dir, S.home) !== trim(dir) ? [{ path: parent(dir, S.home), label: '..', kind: 'up' }] : [];
  rows = [...rec, ...up, ...dirs];
  sel = q && dirs.length ? rec.length : -1;
  renderList(dir);
}

function renderList(dir: string): void {
  const box = byId('list');
  const out: HTMLElement[] = [];
  rows.forEach((it, i) => {
    if (it.kind === 'rec' && i === 0) out.push(lh(t('common.recent')));
    if (it.kind !== 'rec' && (i === 0 || rows[i - 1]?.kind === 'rec'))
      out.push(lh(t('launcher.folders', { dir })));
    const row = el(
      html`<div class="row${i === sel ? ' sel' : ''}"><button class="nm" title="${it.path}">${it.label}</button><button class="op">${t('launcher.claude')}</button></div>`,
    );
    const [nm, opBtn] = [row.querySelector<HTMLElement>('.nm'), row.querySelector<HTMLElement>('.op')];
    if (nm) {
      nm.onclick = () => navigate(it.path);
      nm.ondblclick = () => void go('restore', it.path);
    }
    if (opBtn) opBtn.onclick = () => void go('restore', it.path);
    out.push(row);
  });
  if (!rows.length) out.push(lh(t('launcher.noSubfolders')));
  box.replaceChildren(...out);
  box.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}

function navigate(path: string): void {
  dirIn().value = trim(path) === '/' ? '/' : `${trim(path)}/`;
  dirIn().focus();
  void refresh();
}

export async function openLauncher(): Promise<void> {
  cache = {};
  byId('err').textContent = '';
  byId('launch').classList.add('on');
  navigate(ui().recents[0] ?? '~');
}

function closeLauncher(): void {
  byId('launch').classList.remove('on');
  S.active?.term.focus();
}

/** Opens a tab in `path` after checking it is a folder; it goes to the top of recents. */
export async function go(mode: LaunchMode, path = target()): Promise<void> {
  goSeq++;
  clearTimeout(timer);
  // Full path (no ~): Claude Code keeps conversations by real path and tasks compare paths.
  let dir = trim(path.trim() || '~');
  if (S.home && /^~([\\/]|$)/.test(dir)) dir = trim(S.home + dir.slice(1));
  const err = byId('err');
  try {
    const st = await platform.fs.stat(dir);
    if (!st.isDirectory) throw new Error(t('launcher.notFolder'));
  } catch (e) {
    err.textContent =
      errorKind(e) === 'not_found'
        ? t('launcher.folderDoesntExist')
        : t('launcher.cantOpen', { error: String((e as { message?: unknown })?.message ?? e) });
    // From the palette or `brisa <folder>`.
    if (!byId('launch').classList.contains('on')) toast(err.textContent, 'error');
    return;
  }
  saveConfig((c) => {
    c.ui.recents = [dir, ...c.ui.recents.filter((r) => r !== dir)].slice(0, 8);
  });
  byId('launch').classList.remove('on');
  void launch(dir, mode);
  askNotif();
}

export function initLauncher(): void {
  for (const b of document.querySelectorAll<HTMLElement>('#modes button'))
    b.onclick = () => void go(b.dataset.m as LaunchMode);
  byId('new').onclick = () => void openLauncher();
  byId('launch').onclick = (e) => {
    if ((e.target as HTMLElement).id === 'launch') closeLauncher();
  };
  const box = dirIn();
  box.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), 60);
  });
  box.addEventListener('keydown', (e) => {
    const atEnd = box.selectionStart === box.value.length && box.selectionEnd === box.value.length;
    if (e.key === 'Escape') closeLauncher();
    else if (e.key === 'Enter') {
      e.preventDefault();
      void go(e.shiftKey ? 'shell' : e.ctrlKey || e.metaKey ? 'claude' : 'restore');
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!rows.length) return;
      sel =
        sel < 0 && e.key === 'ArrowUp'
          ? rows.length - 1
          : (sel + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      renderList(split(box.value)[0]);
    } else if ((e.key === 'Tab' && !e.shiftKey) || (e.key === 'ArrowRight' && atEnd && sel >= 0)) {
      e.preventDefault();
      const it = sel >= 0 ? rows[sel] : rows.find((x) => x.kind === 'dir');
      if (it) navigate(it.path);
    } else if (e.key === 'Backspace' && atEnd && /[\\/]$/.test(box.value) && box.value !== '/') {
      e.preventDefault();
      navigate(parent(box.value, S.home));
    }
  });
}
