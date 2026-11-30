// The git panel and the branch pill: status of the active tab's repository, staging, discarding,
// commit and push in one step (Claude writes the message when the box is empty), undo and amend
// the last commit, branches, and the history with each commit's files. Refreshes are coalesced:
// Rust watches the project folder and a slow poll is only a fallback.

import { getLocale, t } from '../i18n';
import {
  type GitFile,
  type GitStatus,
  gitError,
  type LogEntry,
  parseLog,
  parseNameStatus,
  parseStatus,
  type Worktree,
} from '../lib/git';
import { IMG } from '../lib/links';
import { commitPrompt, unfence } from '../lib/prompts';
import { platform, type RunResult } from '../platform';
import { byId, S, saveConfig, single, ui } from '../state';
import { el, html } from '../ui/html';
import { type IconName, icon } from '../ui/icons';
import { toast } from '../ui/toast';
import { renderChips } from './dock';
import { FX, iconFor, iconsLoaded, loadFiles, loadIcons, renderFiles } from './explorer';
import { hidePeek, showPeek } from './links';
import { renderTabs } from './tabs';
import { loadWorktrees, renderWorktrees } from './tasks';
import { saveSession } from './terminal';
import { closeView, closeViews, GIT_KINDS, openView, paintDiff, readText, syncWatch, V } from './viewer';

/** A repository's state as the panel shows it; `none` when the folder is not in git. */
export type RepoState =
  | (GitStatus & {
      none?: false;
      /** Folder by folder (-unormal): enough for the pill, not for the panels. */
      partial: boolean;
      log?: LogEntry[];
      mainWt?: Worktree;
      wts?: Worktree[];
    })
  | { none: true; cwd: string; root?: undefined };

export const G = {
  open: false,
  busy: false,
  again: false,
  pending: null as Promise<void> | null,
  refreshedAt: 0,
  wantAll: false,
  st: null as RepoState | null,
  /** A two-step confirmation in progress: 'discardAll', 'undo', 'discard:<path>', 'wt<path>'… */
  confirm: null as string | null,
  amend: false,
  commit: null as { hash: string; files: GitFile[] | null } | null,
  drawn: '',
  chipsFor: '',
  opRunning: false,
  wtForce: new Set<string>(),
  removing: new Set<string>(),
  /** Bumped after task operations: cached worktree lists go stale. */
  wtGen: 0,
};

/** The repo state when the folder is in git. */
export const repo = (): Exclude<RepoState, { none: true }> | null => (G.st && !G.st.none ? G.st : null);

const gq = <T extends HTMLElement = HTMLElement>(s: string) => {
  const n = document.querySelector<T>(`#git ${s}`);
  if (!n) throw new Error(`Missing element: #git ${s}`);
  return n;
};

/** Short processes in Rust: no console window, the whole tree is killed past the timeout. */
export const run = (cmd: string, args: string[], cwd: string, timeout = 30000): Promise<RunResult> =>
  platform.run(cmd, args, cwd, timeout);

/** git in the active repo, or in `root` for long operations that must stay in their repo. */
export const git = (args: string[], timeout?: number, root = repo()?.root ?? ''): Promise<RunResult> =>
  run('git', ['-c', 'core.quotepath=off', ...args], root, timeout);

/* ---------- where is the tab? ---------- */

async function liveCwd(tab: NonNullable<typeof S.active>): Promise<string> {
  if (tab.dead) return tab.cwd;
  if (tab.osc) return tab.osc; // what the shell said through OSC 7
  const pid = await tab.pty?.pid;
  if (!pid) return tab.cwd;
  if (S.plat === 'darwin') {
    const r = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], tab.cwd, 5000);
    return r.out.match(/^n(.+)$/m)?.[1] || tab.cwd;
  }
  if (S.plat === 'linux')
    return (await run('readlink', [`/proc/${pid}/cwd`], tab.cwd, 5000)).out.trim() || tab.cwd;
  return tab.cwd;
}

// A folder's repo root only changes with `git init` or new tasks, so it is not asked every refresh.
const roots = new Map<string, { root: string | null; at: number }>();
async function rootOf(cwd: string): Promise<string | null> {
  const c = roots.get(cwd);
  if (c && Date.now() - c.at < 120000) return c.root;
  const top = await run('git', ['rev-parse', '--show-toplevel'], cwd, 8000);
  const root = top.code ? null : top.out.trim();
  roots.set(cwd, { root, at: Date.now() });
  return root;
}

// History (only when the current commit changes) and tasks (after task operations or every minute).
const logCache: Record<string, { oid: string; log: LogEntry[]; at: number }> = {};
const wtCache: Record<string, { at: number; gen: number; mainWt?: Worktree; wts: Worktree[] }> = {};

/* ---------- refresh ---------- */

/** Resolves when the state shown includes the latest (also if one was already running). */
export function gitRefresh(): Promise<void> {
  if (G.busy) {
    G.again = true;
    return G.pending ?? Promise.resolve();
  }
  G.pending = refreshNow().finally(() => {
    G.pending = null;
  });
  return G.pending;
}

async function refreshNow(): Promise<void> {
  const tab = S.active;
  if (!tab) return;
  G.busy = true;
  G.refreshedAt = Date.now();
  try {
    const cwd = await liveCwd(tab);
    tab.lastCwd = cwd;
    const root = await rootOf(cwd);
    if (!root) {
      if (tab === S.active) G.st = { none: true, cwd };
      tab.root = null;
    } else {
      // File by file (-uall) only if a panel shows them; folders are enough for the pill (faster).
      const partial = !G.open && !FX.open && !G.wantAll;
      G.wantAll = false;
      const s = await run(
        'git',
        ['status', '--porcelain=v2', '--branch', '-z', partial ? '-unormal' : '-uall'],
        root,
        15000,
      );
      const st: Exclude<RepoState, { none: true }> = { ...parseStatus(s.out, root), partial };
      if (tab.root !== root) {
        tab.root = root;
        renderTabs();
      }
      // Tabs opened in one of Brisa's task folders are labelled with their branch.
      if (!tab.task && /-worktrees[\\/]/.test(root) && st.branch) {
        tab.task = st.branch;
        renderTabs();
        saveSession();
      }
      if (G.open) {
        // History changes with every commit (oid) and its "x minutes ago" ages: also every minute.
        const lc = logCache[root];
        if (lc?.oid === st.oid && Date.now() - lc.at < 60000) st.log = lc.log;
        else {
          st.log =
            st.oid === '(initial)'
              ? []
              : parseLog((await run('git', ['log', '-n', '15', '--format=%h%x09%s%x09%cr'], root)).out);
          logCache[root] = { oid: st.oid, log: st.log, at: Date.now() };
        }
        // Each root keeps the generation it was loaded with: after gitChanged() all go stale.
        let wc = wtCache[root];
        if (!wc || wc.gen !== G.wtGen || Date.now() - wc.at > 60000) {
          const gen = G.wtGen;
          wc = { at: Date.now(), gen, ...(await loadWorktrees(root)) };
          wtCache[root] = wc;
        }
        st.mainWt = wc.mainWt;
        st.wts = wc.wts;
      }
      // If the tab changed meanwhile, this state is another repo's: not shown or used.
      if (tab === S.active) G.st = st;
    }
  } finally {
    G.busy = false;
  }
  if (tab === S.active) {
    renderGit();
    void loadFiles();
    const key = repo()?.root ?? '';
    if (key !== G.chipsFor) {
      G.chipsFor = key;
      renderChips();
    }
  }
  saveSession();
  syncWatch();
  if (G.again) {
    G.again = false;
    await refreshNow();
  }
}

/** After creating, merging or removing tasks (or `git init`): what was cached is stale. */
export function gitChanged(): void {
  roots.clear();
  G.wtGen++;
  gitSoon();
}

let gitTimer: ReturnType<typeof setTimeout> | undefined;
// 300 ms after the last event and never sooner than 1.5 s after the previous refresh: while Claude
// edits or something compiles events arrive in a row, and each refresh is a `git status`.
export function gitSoon(): void {
  clearTimeout(gitTimer);
  gitTimer = setTimeout(() => void gitRefresh(), Math.max(300, 1500 - (Date.now() - G.refreshedAt)));
}

/* ---------- painting ---------- */

const fold = () => ui().gitFold;

/** A foldable section header: chevron + title; folding is remembered between sessions. */
export function foldHead(b: HTMLElement, key: string, title: string): void {
  const folded = !!fold()[key];
  b.replaceChildren(el<SVGElement>(icon(folded ? 'right' : 'down', 12)), title);
  b.setAttribute('aria-expanded', String(!folded));
  b.onclick = () => {
    saveConfig((c) => {
      c.ui.gitFold[key] = !folded;
    });
    G.drawn = '';
    renderGit();
  };
}

const lh = (text: string) => el(html`<p class="lh">${text}</p>`);
const button = (text: string, title: string, onclick: () => void, cls = '') =>
  Object.assign(el<HTMLButtonElement>(html`<button class="${cls}" title="${title}">${text}</button>`), {
    onclick,
  });

/** Name of the file and, after it and dimmer, its folder. */
export function pathCell(path: string) {
  const i = path.lastIndexOf('/');
  // The explorer's file-type icon (once the icons have loaded).
  const ico = iconsLoaded() ? html`<img class="fi" src="${iconFor(path.slice(i + 1), false)}" alt="">` : '';
  return html`${ico}<span class="fn">${path.slice(i + 1)}</span><span class="fd">${i < 0 ? '' : path.slice(0, i)}</span>`;
}

/** Status word for tasks and the detached HEAD. */
export const branchLabel = (st: GitStatus): string => (st.detached ? t('git.detachedHead') : st.branch);

function paintPill(): void {
  const st = G.st;
  const pill = byId('gitpill');
  pill.hidden = !S.active || !st || !!st.none;
  if (!st || st.none) return;
  pill.replaceChildren(
    el(
      html`<span>⎇ ${branchLabel(st)}${st.ahead ? html`<span class="up"> ↑${st.ahead}</span>` : ''}${st.behind ? html`<span class="down"> ↓${st.behind}</span>` : ''}${st.count ? html` <span class="dirty">●</span>${st.count}` : ''}</span>`,
    ),
  );
  pill.title = `${st.name} · ${st.root}\n${
    st.upstream
      ? t('git.commitsPushPull', {
          ahead: st.ahead,
          behind: st.behind,
          upstream: st.upstream,
        })
      : t('git.noRemoteBranch2')
  }`;
}

export function renderGit(): void {
  renderFiles();
  paintPill();
  const st = G.st;
  byId('git').hidden = !G.open || !S.active;
  if (!G.open || !S.active) return;
  byId('git').classList.toggle('norepo', !st || !!st.none);
  gq('#gnone').hidden = !st?.none;
  gq('#grepo').hidden = !st || !!st.none;
  gq('#gwth').hidden = !st || !!st.none;
  if (!st || st.none) {
    gq('#gwt').replaceChildren();
    G.drawn = '';
    return;
  }
  // File icons come from the explorer's set, loaded on first use; repainted when they arrive.
  if (!iconsLoaded()) void loadIcons().then(() => renderGit());
  // Called on every refresh: if nothing it shows has changed, nothing is rebuilt.
  const key = JSON.stringify([
    iconsLoaded(),
    S.active.id,
    st.root,
    st.raw,
    st.log,
    G.confirm,
    G.amend,
    V.diff?.kind,
    V.diff?.path,
    V.diff?.hash,
    G.commit?.hash,
    G.commit?.files?.length,
    [...G.wtForce],
    [...G.removing],
    fold(),
    !!genCtl,
    (st.wts ?? []).map((w) => [w.path, w.branch, w.locked, w.ahead, w.dirty]),
    S.tabs.map((tab) => [tab.cwd, tab.status, tab.busy, tab.dead]),
  ]);
  if (key === G.drawn) return;
  G.drawn = key;
  gq('#gname').textContent = st.name;
  gq('#gpath').textContent = st.root;
  // The name and the caret are separate so only the name is cut (with …) when the panel is narrow.
  const label = branchLabel(st);
  const branch = gq('#gbranch');
  branch.title = label;
  branch.replaceChildren(
    el(html`<span class="gbn">⎇ ${label}</span>`),
    el(html`<span class="gcar">▾</span>`),
  );
  gq('#gsync').textContent = !st.upstream
    ? t('git.noRemoteBranch')
    : st.ahead || st.behind
      ? [st.ahead && t('git.push', { n: st.ahead }), st.behind && t('git.pull', { n: st.behind })]
          .filter(Boolean)
          .join(' · ')
      : t('git.upDate', { upstream: st.upstream });
  const out: HTMLElement[] = [];
  // As in VS Code: one list per path; each row's letter says its state.
  const section = (
    key: string,
    title: string,
    files: { f: GitFile; kind: FileKind }[],
    buttons: [string, () => void, string?][],
  ) => {
    if (!files.length) return;
    const h = el(html`<div class="gsec"><button class="gfold"></button><span class="gacts"></span></div>`);
    foldHead(h.firstElementChild as HTMLElement, key, `${title} (${files.length})`);
    for (const [text, action, cls = ''] of buttons) h.lastElementChild?.append(button(text, '', action, cls));
    out.push(h);
    if (fold()[key]) return;
    for (const x of files.sort((a, b) => a.f.path.localeCompare(b.f.path))) out.push(fileRow(x.f, x.kind));
  };
  section(
    'staged',
    t('git.staged'),
    st.staged.map((f) => ({ f, kind: 'staged' as const })),
    [[t('git.unstageAll'), () => void op(t('git.unstageAll'), ['reset', '-q'])]],
  );
  section(
    'changes',
    t('common.changes'),
    [
      ...st.untracked.map((f) => ({ f, kind: 'new' as const })),
      ...st.changed.map((f) => ({ f, kind: 'changed' as const })),
    ],
    [
      G.confirm === 'discardAll'
        ? [t('git.discardAll'), () => void discardAll(), 'warn']
        : [t('git.discardAll2'), () => confirmFor('discardAll', 3000)],
      [t('git.stageAll'), () => void op(t('git.stageAll'), ['add', '-A'])],
    ],
  );
  if (!out.length) out.push(lh(t('git.noPendingChanges')));
  gq('#gfiles').replaceChildren(...out);
  // Diffs of this repo's files that no longer have changes close (commits, tasks, reviews and
  // files opened to view stay).
  if (!st.partial) {
    const left = new Set([...st.staged, ...st.changed, ...st.untracked].map((f) => f.path));
    closeViews(
      (d) => !(['staged', 'changed', 'new'].includes(d.kind) && d.root === st.root && !left.has(d.path)),
    );
  }
  const cb = gq<HTMLButtonElement>('#gcb');
  cb.textContent = genCtl ? t('git.stop') : G.amend ? t('git.amendLastCommit') : t('common.commitPush');
  cb.disabled = !genCtl && !G.amend && !st.count;
  const hasLog = !!st.log?.length;
  gq('#gundo').hidden = !hasLog;
  gq('#gamend').hidden = !hasLog;
  gq('#gundo').textContent =
    G.confirm === 'undo'
      ? pushed()
        ? t('git.alreadyPushedUndoAnyway')
        : t('git.undo')
      : t('common.undoLast');
  gq('#gundo').className = G.confirm === 'undo' ? 'warn' : '';
  gq('#gamend').textContent = G.amend ? t('git.cancelAmend') : t('common.amendLast');
  renderWorktrees();
  foldHead(gq('#glogh'), 'log', t('common.history'));
  gq('#glog').hidden = !!fold().log;
  gq('#glog').replaceChildren(
    ...(st.log ?? []).flatMap((c) => {
      const open = G.commit?.hash === c.hash;
      const d = el<HTMLButtonElement>(
        html`<button class="glog${open ? ' open' : ''}" title="${t('git.showCommitsFiles')}"><code>${c.hash}</code><span>${c.subject}</span><small>${c.when}</small></button>`,
      );
      d.onclick = () => void toggleCommit(c.hash);
      return open ? [d, commitFiles(c.hash)] : [d];
    }),
  );
}

/** Starts a two-step confirmation that expires after `ms`. */
export function confirmFor(key: string, ms: number): void {
  G.confirm = key;
  renderGit();
  setTimeout(() => {
    if (G.confirm === key) {
      G.confirm = null;
      renderGit();
    }
  }, ms);
}

export type FileKind = 'staged' | 'changed' | 'new';

function fileRow(f: GitFile, kind: FileKind): HTMLElement {
  const sel = V.diff?.path === f.path && V.diff.kind === kind;
  const r = el(
    html`<div class="gf${sel ? ' sel' : ''}"><button class="fp" title="${`${f.path}\n${t('git.showChanges')}`}">${pathCell(f.path)}</button><span class="fa"></span><b class="s${f.s}">${f.s}</b></div>`,
  );
  const fp = r.querySelector<HTMLElement>('.fp');
  const acts = r.querySelector<HTMLElement>('.fa');
  if (!fp || !acts) return r;
  fp.onclick = () => void showDiff(f, kind);
  const root = repo()?.root ?? '';
  if (IMG.test(f.path)) {
    fp.onmouseenter = (e) => void showPeek(`${root}/${f.path}`, e);
    fp.onmouseleave = hidePeek;
  }
  const btn = (ico: IconName | string, title: string, fn: () => void, cls = '') => {
    const b = el<HTMLButtonElement>(
      ico.length < 7 && /^[a-z]+$/.test(ico)
        ? html`<button class="${cls}" title="${title}" aria-label="${title}">${icon(ico as IconName)}</button>`
        : html`<button class="${cls}" title="${title}">${ico}</button>`,
    );
    b.onclick = fn;
    acts.append(b);
  };
  if (kind === 'staged')
    btn('minus', t('git.unstage'), () => void op(null, ['restore', '--staged', '--', f.path]));
  else if (kind === 'new') {
    btn('undo', t('git.moveTrash'), () => void discard(f, kind));
    btn('plus', t('git.stage'), () => void op(null, ['add', '--', f.path]));
  } else {
    // Discarded changes cannot be recovered: a second press within 3 s.
    const key = `discard:${f.path}`;
    if (G.confirm === key)
      btn(
        t('git.discard'),
        t('git.clickAgainDiscardFiles'),
        () => {
          G.confirm = null;
          void discard(f, kind);
        },
        'warn',
      );
    else btn('undo', t('git.discardChanges'), () => confirmFor(key, 3000));
    btn('plus', t('git.stage'), () => void op(null, ['add', '--', f.path]));
  }
  return r;
}

/* ---------- a commit's files ---------- */

async function toggleCommit(hash: string): Promise<void> {
  if (G.commit?.hash === hash) {
    G.commit = null;
    renderGit();
    return;
  }
  G.commit = { hash, files: null };
  renderGit();
  const r = await git(['show', '--format=', '--name-status', '-M', '--first-parent', hash]);
  if (G.commit?.hash !== hash) return;
  G.commit.files = parseNameStatus(r.out);
  renderGit();
}

function commitFiles(hash: string): HTMLElement {
  const box = el(html`<div class="gcf"></div>`);
  const files = G.commit?.files;
  if (!files) box.append(lh(t('common.loading')));
  else if (!files.length) box.append(lh(t('git.noFilesMergeEmpty')));
  else
    for (const f of files) {
      const sel = V.diff?.kind === 'commit' && V.diff.hash === hash && V.diff.path === f.path;
      const r = el(
        html`<div class="gf${sel ? ' sel' : ''}"><button class="fp" title="${`${f.path}\n${t('git.showCommitsChanges')}`}">${pathCell(f.path)}</button><b class="s${f.s}">${f.s}</b></div>`,
      );
      const fp = r.querySelector<HTMLElement>('.fp');
      if (fp) {
        fp.onclick = () => void showCommitDiff(hash, f.path);
        if (IMG.test(f.path)) {
          fp.onmouseenter = (e) => void showPeek(`${repo()?.root ?? ''}/${f.path}`, e);
          fp.onmouseleave = hidePeek;
        }
      }
      box.append(r);
    }
  return box;
}

async function showCommitDiff(hash: string, path: string): Promise<void> {
  const d = openView({ path, kind: 'commit', hash }, `${hash} · ${path}`);
  paintDiff(await git(['show', '--format=', '-M', '--first-parent', hash, '--', path]), false, d);
}

/** A file's changes: added content for new files, the diff otherwise. */
export async function showDiff(f: GitFile, kind: FileKind): Promise<void> {
  const st = repo();
  if (!st) return;
  // Staged changes do not change when the file is edited: only unstaged ones are watched.
  const d = openView(
    {
      path: f.path,
      kind,
      root: st.root,
      ...(kind !== 'staged' && { abs: `${st.root}/${f.path}`, reopen: () => showDiff(f, kind) }),
    },
    f.path,
  );
  if (kind === 'new') {
    const [text, err] = await readText(`${st.root}/${f.path}`);
    paintDiff(
      text == null
        ? { err: err ?? '' }
        : {
            out: text
              .split('\n')
              .map((l) => `+${l}`)
              .join('\n'),
          },
      false,
      d,
    );
    return;
  }
  paintDiff(await git(['diff', ...(kind === 'staged' ? ['--cached'] : []), '--', f.path]), false, d);
}

/* ---------- operations ---------- */

/** Panel messages; with the panel closed they float as a toast so they are not lost. */
export function msg(text: string, bad = false): void {
  const m = gq('#gmsg');
  m.textContent = text;
  m.className = bad ? 'bad' : '';
  if (text && (!G.open || !S.active) && !text.endsWith('…')) toast(text, bad ? 'error' : 'ok');
}

export async function op(text: string | null, args: string[], timeout?: number): Promise<boolean> {
  if (!repo() || G.opRunning) return false;
  G.opRunning = true;
  for (const b of document.querySelectorAll<HTMLButtonElement>('#git button')) b.disabled = true;
  if (text) msg(`${text}…`);
  const r = await git(args, timeout).finally(() => {
    G.opRunning = false;
  });
  for (const b of document.querySelectorAll<HTMLButtonElement>('#git button')) b.disabled = false;
  if (r.code) msg(gitError(r) || t('common.error'), true);
  else if (text) msg(t('git.done', { label: text }));
  G.drawn = ''; // every button was re-enabled: repaint even if the state is the same
  await gitRefresh();
  return !r.code;
}

export const NET = {
  fetch: () => op('Fetch', ['fetch'], 120000),
  pull: () => op('Pull', ['pull'], 120000),
  push: () => op('Push', repo()?.upstream ? ['push'] : ['push', '-u', 'origin', 'HEAD'], 120000),
  stash: () => op('Stash', ['stash', 'push', '-u']),
  pop: () => op('Stash pop', ['stash', 'pop']),
};

async function discard(f: GitFile, kind: FileKind): Promise<void> {
  const st = repo();
  if (!st) return;
  closeViews((d) => !(['staged', 'changed', 'new'].includes(d.kind) && d.path === f.path));
  if (kind === 'new')
    await platform.fs.trash(`${st.root}/${f.path}`).catch((e: unknown) => msg(errorText(e), true));
  else await op(null, ['restore', '--', f.path]);
  void gitRefresh();
}

const errorText = (e: unknown) => String((e as { message?: unknown })?.message ?? e);

/** Discards everything unstaged: new files go to the trash, changes are reverted; staged stays. */
async function discardAll(): Promise<void> {
  G.confirm = null;
  const st = repo();
  if (!st) return;
  closeViews((d) => !['new', 'changed'].includes(d.kind));
  for (const f of st.untracked)
    await platform.fs.trash(`${st.root}/${f.path}`).catch((e: unknown) => msg(errorText(e), true));
  if (st.changed.length) await op(t('git.discardAll2'), ['restore', '--worktree', '--', ':/']);
  else void gitRefresh();
}

/* ---------- commit ---------- */

let genCtl: AbortController | null = null;

export function abortGenerate(): void {
  genCtl?.abort();
}

const box = () => gq<HTMLTextAreaElement>('#gcm');

// Commit and push in one step: with nothing staged everything is staged, with an empty box Claude
// writes the message, then commit and push (if the repository has a remote).
async function commit(): Promise<void> {
  // While Claude writes the message, pressing again stops it (never a commit of half a message).
  if (genCtl) {
    genCtl.abort();
    return;
  }
  const st = repo();
  if (!st) return;
  const m = box().value.trim();
  if (G.amend) {
    // Amends the last commit: staged changes are added and, with text, it replaces the message.
    if (await op(t('git.amendCommit'), ['commit', '--amend', ...(m ? ['-m', m] : ['--no-edit'])])) {
      G.amend = false;
      box().value = '';
      fitGcm();
      renderGit();
    }
    return;
  }
  if (!st.staged.length && !(await op(t('git.stageAll'), ['add', '-A']))) return;
  // Claude describes what is staged; if it is stopped or fails, there is no commit.
  if (!m && !(await generateMessage())) return;
  if (!(await op(t('git.commit'), ['commit', '-m', box().value.trim()]))) return;
  box().value = '';
  fitGcm();
  if ((await git(['remote'])).out.trim()) await NET.push();
  else msg(t('git.committedRepositoryHasNo'));
}

/** The last commit is on the remote if the branch is level with it (nothing to push). */
const pushed = () => !!repo()?.upstream && !repo()?.ahead;
const lastMessage = async () => (await git(['log', '-1', '--format=%B'])).out.trim();

async function undo(): Promise<void> {
  if (G.confirm !== 'undo') return confirmFor('undo', 4000);
  G.confirm = null;
  if ((await git(['rev-parse', '--verify', '-q', 'HEAD~1'])).code) {
    msg(t('git.repositorysFirstCommitCant'), true);
    renderGit();
    return;
  }
  const m = await lastMessage();
  const wasPushed = pushed();
  if (await op(t('git.undoCommit'), ['reset', '--soft', 'HEAD~1'])) {
    box().value = m;
    fitGcm();
    msg(t('git.commitUndoneChangesAre') + (wasPushed ? ` ${t('git.wasAlreadyPushedRemoving')}` : ''));
  }
}

async function amend(): Promise<void> {
  G.amend = !G.amend;
  if (G.amend) {
    box().value = await lastMessage();
    fitGcm();
    box().focus();
    msg(t('git.editMessageStageFiles') + (pushed() ? ` ${t('git.carefulAlreadyPushedYoull')}` : ''));
  } else {
    box().value = '';
    fitGcm();
    msg('');
  }
  renderGit();
}

/** The message box starts at 4 lines (CSS min-height) and grows with the text, up to a maximum.
 *  With the panel closed it is not measured (it would be 0): the CSS height stays. */
export function fitGcm(): void {
  const b = document.querySelector<HTMLTextAreaElement>('#gcm');
  if (!b) return;
  b.style.height = '';
  if (!b.offsetParent) return;
  b.style.height = `${Math.min(b.scrollHeight + 2, 260)}px`;
}

export const sampleError = (e: unknown): string =>
  (e as { name?: string })?.name === 'TimeoutError' ? t('git.claudeDidntAnswerTime') : errorText(e);

/** True if it left a message in the box; meanwhile the Commit button becomes "Stop". */
async function generateMessage(): Promise<boolean> {
  const st = repo();
  if (!st) return false;
  const ctl = new AbortController();
  genCtl = ctl;
  gq('#gcb').textContent = t('git.stop');
  const staged = st.staged.length > 0;
  // Without commits there is no HEAD yet: compare against the index.
  const against = staged ? ['--cached'] : st.oid === '(initial)' ? [] : ['HEAD'];
  const [diff, stat, log] = await Promise.all([
    git(['diff', ...against]),
    git(['diff', ...against, '--stat']),
    st.oid === '(initial)'
      ? Promise.resolve({ out: '', err: '', code: 0 })
      : git(['log', '-n', '10', '--format=%s']),
  ]);
  const news = staged ? [] : st.untracked.map((f) => f.path);
  if (!diff.out.trim() && !news.length) {
    genDone();
    msg(t('git.thereAreNoChanges'), true);
    return false;
  }
  const prompt = commitPrompt(getLocale(), { log: log.out, stat: stat.out, diff: diff.out, news });
  const before = box().value;
  msg(t('git.claudeWritingMessage'));
  try {
    const text = await platform.sample(prompt, {
      modelTier: 'quick',
      timeout: 60000,
      signal: ctl.signal,
      onText: (text) => {
        box().value = text;
        fitGcm();
      },
    });
    box().value = unfence(text);
    fitGcm();
    msg(t('git.messageGeneratedReviewBefore'));
    return true;
  } catch (e) {
    box().value = before;
    const aborted = (e as { name?: string })?.name === 'AbortError';
    msg(aborted ? '' : t('git.couldntGenerate', { error: sampleError(e) }), !aborted);
    return false;
  } finally {
    genDone();
  }
}

/** Generation over: the button gets its text back (renderGit sets it). */
function genDone(): void {
  genCtl = null;
  G.drawn = '';
  renderGit();
}

/* ---------- branches ---------- */

let branches: { name: string; remote?: boolean }[] = [];
let showRemote = false;

async function openBranches(): Promise<void> {
  const list = gq('#gbranches');
  list.hidden = !list.hidden;
  if (list.hidden) return;
  const [l, r] = await Promise.all([
    git(['branch', '--format=%(refname:short)', '--sort=-committerdate']),
    git(['branch', '-r', '--format=%(refname:short)', '--sort=-committerdate']),
  ]);
  const local = l.out.split('\n').filter(Boolean);
  const remote = r.out
    .split('\n')
    .filter(
      (b) => b && !b.endsWith('/HEAD') && b.includes('/') && !local.includes(b.replace(/^[^/]+\//, '')),
    );
  branches = [...local.map((name) => ({ name })), ...remote.map((name) => ({ name, remote: true }))];
  showRemote = false;
  gq<HTMLInputElement>('#gbf').value = '';
  renderBranches();
  gq('#gbf').focus();
}

function renderBranches(): void {
  const q = gq<HTMLInputElement>('#gbf').value.trim();
  const ql = q.toLowerCase();
  const current = repo()?.branch;
  // Branches only on the remote (Dependabot's, say) can be many: hidden until asked for or
  // searched; local ones always show.
  const all = !!q || showRemote;
  const matches = branches.filter((b) => b.name.toLowerCase().includes(ql));
  const hiddenRemote = all ? 0 : matches.filter((b) => b.remote).length;
  const list = matches.filter((b) => all || !b.remote).slice(0, 60);
  const rows: HTMLElement[] = list.flatMap((b, i) => {
    const x = el<HTMLButtonElement>(
      html`<button class="${b.remote ? 'rem' : ''}" title="${b.name}">${b.name === current ? '✓ ' : ''}${b.name}</button>`,
    );
    x.onclick = () => switchTo(b);
    return b.remote && !list[i - 1]?.remote ? [lh(t('git.remoteOnly2')), x] : [x];
  });
  if (hiddenRemote)
    rows.push(
      button(
        t('git.remoteOnly', { n: hiddenRemote }),
        t('git.branchesDontHaveLocally'),
        () => {
          showRemote = true;
          renderBranches();
          gq('#gbf').focus();
        },
        'more',
      ),
    );
  if (q && !branches.some((b) => b.name === q))
    rows.unshift(button(t('git.createBranch', { name: q }), '', () => createBranch(q), 'new'));
  gq('#gbl').replaceChildren(...rows);
}

export function switchTo(b: { name: string; remote?: boolean }): void {
  gq('#gbranches').hidden = true;
  const name = b.remote ? b.name.replace(/^[^/]+\//, '') : b.name;
  void op(t('git.switching', { name }), ['switch', name]);
}

function createBranch(name: string): void {
  gq('#gbranches').hidden = true;
  void op(t('git.creating', { name }), ['switch', '-c', name]);
}

/* ---------- panel ---------- */

export function toggleGit(on = !G.open): void {
  G.open = on;
  // Closing the panel closes the viewer tabs that come from it; open files stay.
  if (!on) closeViews((d) => !GIT_KINDS.includes(d.kind));
  saveConfig((c) => {
    c.ui.gitOpen = on;
  });
  void gitRefresh();
  renderGit();
  // On open, the message box fits what it holds.
  if (on) requestAnimationFrame(fitGcm);
}

export function initGit(): void {
  G.open = ui().gitOpen;
  for (const b of document.querySelectorAll<HTMLElement>('#git [data-g]'))
    b.onclick = () => void NET[b.dataset.g as keyof typeof NET]();
  gq('#gcb').onclick = () => void commit();
  gq('#gundo').onclick = () => void undo();
  gq('#gamend').onclick = () => void amend();
  box().addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void commit();
  });
  box().addEventListener('input', fitGcm);
  byId('gdc').onclick = () => {
    closeView();
    renderGit();
  };
  gq('#ginit').onclick = async () => {
    const st = G.st;
    if (!st?.none) return;
    const r = await run('git', ['init'], st.cwd);
    if (r.code) msg(r.err, true);
    gitChanged();
  };
  gq('#gclose').onclick = () => toggleGit(false);
  byId('gitpill').onclick = () => toggleGit();
  gq('#gbranch').onclick = () => void openBranches();
  gq('#gbf').addEventListener('input', renderBranches);
  gq('#gbf').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') gq('#gbranches').hidden = true;
    if (e.key === 'Enter') gq<HTMLButtonElement>('#gbl button').click();
  });
  // Rust watches the project folder and reports changes (Windows and macOS): polling is only a
  // fallback every minute. Linux is not watched recursively (it would exhaust inotify), so there
  // it polls every 5 s.
  setInterval(() => {
    if (S.focused && Date.now() - G.refreshedAt > (S.plat === 'linux' ? 5000 : 60000)) void gitRefresh();
  }, 5000);
  // Without focus it waits: coming back to the window refreshes (focus event).
  platform.on('project', () => {
    if (S.focused) gitSoon();
  });
  // A quiet fetch every 3 min per repo, to know what is waiting upstream without pressing Fetch.
  const fetchedAt: Record<string, number> = {};
  setInterval(
    single(async () => {
      const st = repo();
      if (!st?.upstream || !S.focused || Date.now() - (fetchedAt[st.root] ?? 0) < 180000) return;
      fetchedAt[st.root] = Date.now();
      // --prune: branches deleted upstream (Dependabot's, once merged) disappear here too.
      await run('git', ['-c', 'credential.interactive=false', 'fetch', '--quiet', '--prune'], st.root, 60000);
      gitSoon();
    }),
    20000,
  );
}
