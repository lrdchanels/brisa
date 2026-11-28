// Search in the active terminal (Ctrl+Shift+F / ⌘F). Highlights follow the accent colour.

import { t } from '../i18n';
import { byId, prefs, S } from '../state';

const findOpts = () => {
  const a = prefs().accent;
  const ruler = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim();
  return {
    decorations: {
      matchBackground: `${a}40`,
      activeMatchBackground: `${a}b0`,
      matchOverviewRuler: a,
      activeMatchColorOverviewRuler: ruler,
    },
  };
};

const input = () => byId<HTMLInputElement>('findq');

export function findCount(index: number, count: number): void {
  byId('findn').textContent = count ? t('find.of', { i: index + 1, n: count }) : t('common.noResults');
}

export function openFind(): void {
  const a = S.active;
  if (!a) return;
  byId('find').hidden = false;
  const s = a.term.getSelection();
  const box = input();
  if (s && !s.includes('\n')) box.value = s;
  box.focus();
  box.select();
  if (box.value) doFind(1);
}

function doFind(dir: number): void {
  const a = S.active;
  const q = input().value;
  if (!a || !q) {
    byId('findn').textContent = '';
    a?.search.clearDecorations();
    return;
  }
  const opts = { ...findOpts(), incremental: dir === 0 };
  if (dir < 0) a.search.findPrevious(q, opts);
  else a.search.findNext(q, opts);
}

function closeFind(): void {
  byId('find').hidden = true;
  S.active?.search.clearDecorations();
  S.active?.term.focus();
}

export function closeFindIfOpen(): void {
  if (!byId('find').hidden) closeFind();
}

export function initFind(): void {
  const box = input();
  box.addEventListener('input', () => doFind(0));
  box.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      doFind(e.shiftKey ? -1 : 1);
    }
    if (e.key === 'Escape') closeFind();
  });
  byId('findp').onclick = () => doFind(-1);
  byId('findnx').onclick = () => doFind(1);
  byId('findx').onclick = closeFind;
}
