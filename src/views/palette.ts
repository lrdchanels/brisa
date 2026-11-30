// The command palette (Ctrl+Shift+K / ⌘K): actions, tabs, recent projects, scripts, git and
// branches; also Open file (Ctrl+Shift+P / ⌘P), Claude's commands and skills, and questions that
// take a line of text (a new task).

import { t } from '../i18n';
import { base } from '../lib/paths';
import { platform } from '../platform';
import { byId, S, ui } from '../state';
import { el, html } from '../ui/html';
import { FX, fileItems, toggleFiles } from './explorer';
import { openFind } from './find';
import { G, git, NET, repo, switchTo, toggleGit } from './git';
import { go, openLauncher } from './launcher';
import { notesOpen, toggleNotes } from './notes';
import { commandItems, loadScripts, type PaletteItem, runScript } from './project';
import { openSettings } from './settings';
import { duplicate, modName, rename } from './tabs';
import { askWorktree } from './tasks';
import { close, label, select, zoom } from './terminal';

/** A question: the palette takes one line of text and `submit` answers with an error or nothing. */
export interface PaletteAsk {
  placeholder: string;
  help: string;
  action: string;
  value?: string;
  submit: (value: string, shift: boolean) => Promise<string | undefined>;
  running?: boolean;
}

type Source = () => Promise<PaletteItem[]>;

let items: (PaletteItem & { k?: string })[] = [];
let shown: PaletteItem[] = [];
let sel = 0;
let ask: PaletteAsk | null = null;
let files = false;

const input = () => byId<HTMLInputElement>('palq');
const lh = (text: string) => el(html`<p class="lh">${text}</p>`);

export async function openPal(
  question: PaletteAsk | null = null,
  source: Source | null = null,
): Promise<void> {
  ask = question;
  files = source === fileItems;
  const box = input();
  box.value = question?.value ?? '';
  box.placeholder = question
    ? question.placeholder
    : files
      ? t('common.openFile')
      : source === commandItems
        ? t('palette.searchClaudeCodeCommands')
        : t('palette.searchActionsTabsProjects');
  byId('palerr').textContent = '';
  byId('pal').classList.add('on');
  box.focus();
  items = [];
  if (files) renderPal();
  items = question ? [] : await (source ?? palItems)();
  renderPal();
}

export const openFiles = (): Promise<void> => openPal(null, fileItems);
export const openCommands = (): Promise<void> => openPal(null, commandItems);

function closePal(): void {
  byId('pal').classList.remove('on');
  S.active?.term.focus();
}

type Group = 'actions' | 'tabs' | 'projects' | 'scripts' | 'git' | 'branches';
const ORDER: Group[] = ['actions', 'tabs', 'projects', 'scripts', 'git', 'branches'];

async function palItems(): Promise<PaletteItem[]> {
  const st = repo();
  const out: (PaletteItem & { g: Group })[] = [];
  const add = (g: Group, text: string, run: () => void, hint = '') =>
    out.push({ g, group: '', label: text, run, hint });
  const k = modName();
  add('actions', t('common.newSession'), () => void openLauncher(), `${k}T`);
  add('actions', t('common.openFile'), () => void openFiles(), `${k}P`);
  add('actions', t('palette.claudeCommandsSkills'), () => void openCommands(), t('palette.projectGlobal'));
  if (S.active) {
    add('actions', t('common.findTerminal'), openFind, `${k}F`);
    add('actions', t('common.closeTab'), () => close(), `${k}W`);
  }
  add(
    'actions',
    FX.open ? t('palette.hideFileExplorer') : t('palette.showFileExplorer'),
    () => toggleFiles(),
    `${k}B`,
  );
  add('actions', G.open ? t('palette.hideGitPanel') : t('palette.showGitPanel'), () => toggleGit(), `${k}G`);
  add('actions', notesOpen() ? t('notes.hide') : t('notes.show'), () => toggleNotes(), `${k}N`);
  if (st) {
    add('actions', t('palette.newParallelTask'), askWorktree, t('palette.branchFolderClaudeWork'));
    const net: [keyof typeof NET, string][] = [
      ['pull', 'Pull'],
      ['push', 'Push'],
      ['fetch', 'Fetch'],
      ['stash', 'Stash'],
      ['pop', 'Stash pop'],
    ];
    for (const [key, name] of net) add('git', name, () => void NET[key](), st.branch);
  }
  add('actions', t('common.biggerText'), () => zoom(1));
  add('actions', t('common.smallerText'), () => zoom(-1));
  add('actions', t('common.settings'), () => void openSettings(), `${k},`);
  add('actions', t('palette.dataFolder'), () => void platform.openDataFolder().catch(() => {}));
  add('actions', t('palette.logFolder'), () => void platform.openLogFolder().catch(() => {}));
  const a = S.active;
  if (a) {
    add('actions', t('palette.renameTab'), () => rename(a), t('palette.doubleClickTab'));
    add('actions', t('palette.duplicateTab'), () => void duplicate(a));
  }
  S.tabs.forEach((tab, i) => {
    add('tabs', label(tab), () => select(tab), `${k}${i + 1} · ${tab.lastCwd || tab.cwd}`);
  });
  // As in the launcher: checks the folder, moves it up in recents and resumes its conversation.
  for (const r of ui().recents)
    add('projects', t('palette.claude', { name: base(r) }), () => void go('restore', r), r);
  for (const sc of await loadScripts(st?.root || S.active?.lastCwd))
    add('scripts', sc.cmd, () => runScript(sc.cmd, sc.name));
  if (st) {
    const r = await git(['branch', '--format=%(refname:short)', '--sort=-committerdate']);
    for (const b of r.out.split('\n').filter(Boolean))
      if (b !== st.branch) add('branches', t('palette.switch', { name: b }), () => switchTo({ name: b }));
  }
  const names: Record<Group, string> = {
    actions: t('palette.actions'),
    tabs: t('palette.tabs'),
    projects: t('palette.projects'),
    scripts: t('palette.scripts'),
    git: t('palette.git'),
    branches: t('palette.branches'),
  };
  return out
    .sort((x, y) => ORDER.indexOf(x.g) - ORDER.indexOf(y.g))
    .map((it) => ({ ...it, group: names[it.g] }));
}

function renderPal(): void {
  const box = byId('pall');
  if (ask) {
    const v = input().value.trim();
    box.replaceChildren(lh(v ? t('palette.enter', { action: ask.action, value: v }) : ask.help));
    return;
  }
  const words = input().value.toLowerCase().split(/\s+/).filter(Boolean);
  // Each item's search text is computed once (noticeable with thousands of files).
  let list = items.filter((it) => {
    it.k ??= `${it.group} ${it.label} ${it.hint}`.toLowerCase();
    const key = it.k;
    return words.every((w) => key.includes(w));
  });
  // With files: name matches first, then the shortest paths.
  if (files && words.length) {
    const w = words.at(-1) ?? '';
    const recents = t('common.recent');
    const score = (it: PaletteItem) =>
      (it.group === recents ? 0 : 1e5) + (it.label.toLowerCase().includes(w) ? 0 : 1e4) + it.hint.length;
    list.sort((x, y) => score(x) - score(y));
  }
  list = list.slice(0, 80);
  sel = Math.min(sel, Math.max(0, list.length - 1));
  const out: HTMLElement[] = [];
  list.forEach((it, i) => {
    if (!i || list[i - 1]?.group !== it.group) out.push(lh(it.group));
    const b = el<HTMLButtonElement>(
      html`<button class="pi${i === sel ? ' sel' : ''}"><span>${it.label}</span><small>${it.hint}</small></button>`,
    );
    b.onclick = () => {
      closePal();
      it.run();
    };
    b.onmousemove = () => {
      if (sel === i) return;
      box.querySelector('.pi.sel')?.classList.remove('sel');
      b.classList.add('sel');
      sel = i;
    };
    out.push(b);
  });
  if (!list.length) out.push(lh(t('common.noResults')));
  box.replaceChildren(...out);
  box.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  shown = list;
}

export function initPalette(): void {
  const box = input();
  box.addEventListener('input', () => {
    sel = 0;
    renderPal();
  });
  box.addEventListener('keydown', async (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') closePal();
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (shown.length) {
        sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
        renderPal();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (ask) {
        const q = ask;
        if (q.running) return;
        q.running = true;
        byId('palerr').textContent = t('palette.oneMoment');
        const err = await q.submit(box.value.trim(), e.shiftKey).finally(() => {
          q.running = false;
        });
        if (ask !== q) return;
        if (err) byId('palerr').textContent = err;
        else closePal();
      } else {
        const it = shown[sel];
        if (it) {
          closePal();
          it.run();
        }
      }
    }
  });
  byId('pal').onclick = (e) => {
    if ((e.target as HTMLElement).id === 'pal') closePal();
  };
}
