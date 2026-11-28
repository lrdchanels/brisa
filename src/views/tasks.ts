// Parallel tasks: a request → branch + worktree + Claude working in it. The panel shows each
// task's state; it can be reviewed by Claude and finished in one step (commit, merge, optional
// push and cleanup). Reviews (of a task or of the active tab's changes) open in the viewer.

import { getLocale, t } from '../i18n';
import { branchName, gitError, LOCAL_FILE, parseWorktrees, taskDir, type Worktree } from '../lib/git';
import { inside, samePath } from '../lib/paths';
import { reviewForClaude, reviewPrompt, taskCommitPrompt } from '../lib/prompts';
import { platform } from '../platform';
import { byId, S, sleep, type Tab, ui } from '../state';
import { el, html } from '../ui/html';
import { icon } from '../ui/icons';
import { confirmFor, foldHead, G, git, gitChanged, msg, renderGit, repo, run, sampleError } from './git';
import { openPal } from './palette';
import { close, launch, select, send } from './terminal';
import { openView, paintDiff, V, type ViewDoc } from './viewer';

const gq = (s: string) => {
  const n = document.querySelector<HTMLElement>(`#git ${s}`);
  if (!n) throw new Error(`Missing element: #git ${s}`);
  return n;
};
const same = (a: string, b: string) => samePath(a, b, S.plat);
const lines = (out: string) => out.split('\n').filter(Boolean);
const NO_BRANCH = () => t('tasks.noBranch');
const branchOf = (w: Worktree) => w.branch || NO_BRANCH();

/** The repo's tasks: per task, commits ahead of the main branch and uncommitted changes. */
export async function loadWorktrees(root: string): Promise<{ mainWt?: Worktree; wts: Worktree[] }> {
  const all = parseWorktrees((await run('git', ['worktree', 'list', '--porcelain'], root)).out);
  const mainWt = all[0]; // the repository's main folder is always first
  const wts = all.filter((w) => !same(w.path, root));
  await Promise.all(
    wts.map(async (w) => {
      if (!mainWt || same(w.path, mainWt.path)) return;
      const [ahead, dirty] = await Promise.all([
        run('git', ['rev-list', '--count', `${mainWt.branch}..${w.branch}`], root),
        run('git', ['status', '--porcelain', '-unormal'], w.path),
      ]);
      w.ahead = Number(ahead.out.trim()) || 0;
      w.dirty = lines(dirty.out).length;
    }),
  );
  return { mainWt, wts };
}

/* ---------- new task ---------- */

export function askWorktree(): void {
  if (!repo()) return;
  setTimeout(
    () =>
      void openPal({
        placeholder: t('tasks.whatShouldClaudeDo'),
        help: t('tasks.createsBranchFolderTask'),
        action: t('tasks.createTask'),
        submit: (task, shift) => newTask(task, !shift),
      }),
    0,
  );
}

async function branchFor(task: string, root: string): Promise<string> {
  const stamp = Date.now().toString(36);
  let name = branchName(task, stamp);
  if ((await git(['check-ref-format', '--branch', name], undefined, root)).code) name = branchName('', stamp);
  // Taken: numbered.
  const first = name;
  for (let i = 2; i < 100; i++) {
    if ((await git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], undefined, root)).code) break;
    name = `${first}-${i}`;
  }
  return name;
}

/** Returns an error to show in the palette, or nothing when the task started. */
async function newTask(task: string, plan: boolean): Promise<string | undefined> {
  const st = repo();
  if (!task || !st) return t('tasks.writeWhatClaudeShould');
  msg(t('tasks.creatingTask'));
  const name = await branchFor(task, st.root);
  const dir = taskDir(st.root, name);
  const r = await git(['worktree', 'add', '-b', name, dir], 60000, st.root);
  if (r.code) {
    msg('');
    return gitError(r, 1);
  }
  gitChanged(); // the card shows at once, without waiting for the folder to be prepared
  const copied = await copyLocalFiles(st.root, dir);
  msg(
    `${t('tasks.taskCreated', { name })}${copied.length ? ` ${t('tasks.copied', { files: copied.join(', ') })}` : ''}.`,
  );
  // No dependency install: planning does not need it, and Claude installs them if needed later.
  void launch(dir, 'claude', { prompt: task, task: name, near: st.root, plan });
}

/** What git does not copy into the new folder: local configuration (.env…). */
async function copyLocalFiles(root: string, dir: string): Promise<string[]> {
  const ig = await git(
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'],
    undefined,
    root,
  );
  const copied: string[] = [];
  for (const f of lines(ig.out).filter((f) => !f.endsWith('/') && LOCAL_FILE.test(f))) {
    // Byte for byte: a Latin-1 .env or a *.local.sqlite are not damaged.
    try {
      await platform.fs.copy(`${root}/${f}`, `${dir}/${f}`);
      copied.push(f);
    } catch {}
  }
  return copied;
}

/* ---------- cards ---------- */

const button = (text: string, title: string, onclick: () => void, cls = '') =>
  Object.assign(el<HTMLButtonElement>(html`<button class="${cls}" title="${title}">${text}</button>`), {
    onclick,
  });

export function renderWorktrees(): void {
  const st = repo();
  const wts = st?.wts ?? [];
  const main = st?.mainWt;
  gq('#gwth').hidden = false;
  foldHead(gq('#gwtt'), 'tasks', t('common.parallelTasksWorktrees'));
  const folded = !!ui().gitFold.tasks;
  gq('#gwt').hidden = folded;
  gq('#gwt').replaceChildren(
    ...wts.map((w) => {
      // A card: the whole branch on top (it identifies the task) with the remove button in the
      // corner; below, the state and the actions, which wrap if the panel is narrow.
      const locked = w.locked != null;
      const tab = S.tabs.find((x) => same(x.cwd, w.path));
      const [cls, word] = !tab
        ? ['', t('tasks.notOpen')]
        : tab.dead
          ? ['', t('tasks.closed')]
          : tab.status === 'ask'
            ? ['ask', t('tasks.waiting')]
            : tab.busy
              ? ['busy', t('tasks.working')]
              : ['ok', t('tasks.ready')];
      const title = `${branchOf(w)}\n${w.path}${locked ? `\n${t('tasks.locked')}${w.locked ? `: ${w.locked}` : ''}` : ''}`;
      const r = el(
        html`<div class="wt"><div class="wth"><b>⎇</b><button class="fp" title="${title}">${branchOf(w)}${locked ? ' 🔒' : ''}</button><span class="wtx"></span></div><div class="wtl"><span class="wst"></span><span class="fa"></span></div></div>`,
      );
      const name = r.querySelector<HTMLElement>('.fp');
      const state = r.querySelector<HTMLElement>('.wst');
      const acts = r.querySelector<HTMLElement>('.fa');
      if (!name || !state || !acts) return r;
      const isMain = !!main && same(w.path, main.path);
      // Reopening a task resumes its conversation (if there is none, a new one starts).
      name.onclick = () => {
        if (tab) select(tab);
        else void launch(w.path, 'restore', isMain ? {} : { task: w.branch, near: main?.path });
      };
      if (w.ahead != null) {
        state.className = `wst ${cls}`;
        state.textContent = `● ${word}${w.ahead ? ` · ${w.ahead}↑` : ''}${w.dirty ? ` · ${w.dirty}✎` : ''}`;
        state.title = `${t('tasks.claude', { state: word })}\n${t('tasks.commitsMergeFilesUncommitted', { ahead: w.ahead, dirty: w.dirty ?? 0 })}`;
      }
      // Being removed: only the name and the notice, no actions (nothing pressed half-way).
      if (G.removing.has(w.path)) {
        r.classList.add('gone');
        state.className = 'wst';
        state.textContent = `● ${t('tasks.removing')}`;
        name.onclick = null;
        return r;
      }
      const key = `wt${w.path}`;
      const force = locked || G.wtForce.has(w.path);
      const x =
        G.confirm === key
          ? button(
              force ? t('tasks.force') : t('tasks.remove'),
              (force ? t('tasks.deletesEvenIfLocked') : t('tasks.deletesTaskFolder')) +
                t('tasks.branchDeletedIfAlready'),
              () => void removeWorktree(w, force),
              'warn',
            )
          : Object.assign(
              el<HTMLButtonElement>(
                html`<button title="${t('tasks.removeTaskClosesTab')}">${icon('x')}</button>`,
              ),
              {
                onclick: () => {
                  G.confirm = key;
                  renderGit();
                },
              },
            );
      // Seeing and merging only make sense for tasks, not for the main folder.
      if (main && !isMain) {
        const mkey = `merge${w.path}`;
        const vars = { branch: branchOf(w), main: main.branch };
        acts.prepend(
          button(
            t('common.changes'),
            t('tasks.everythingTaskChangedCompared', vars),
            () => void showTaskDiff(w, main),
          ),
          button(t('common.review'), t('tasks.quickReviewChangesClaude'), () => void reviewTask(w, main)),
          // Finish: commit what is pending (Claude's message), merge into main and remove, in one step.
          ...(G.confirm === mkey
            ? [
                button(
                  t('tasks.finish'),
                  t('tasks.commitPendingChangesMerge', vars),
                  () => void finishTask(w, main),
                  'warn',
                ),
                button(
                  t('tasks.finishPush'),
                  t('tasks.samePlusPush', vars),
                  () => void finishTask(w, main, true),
                  'warn',
                ),
              ]
            : [
                button(t('tasks.finish2'), t('tasks.commitPendingChangesMerge', vars), () =>
                  confirmFor(mkey, 5000),
                ),
              ]),
        );
      }
      // The main folder (seen from a task) is not removable: its tabs would close and git refuses.
      if (!isMain) r.querySelector('.wtx')?.append(x);
      // No state and no actions (the main folder without data): the second line is not needed.
      if (!state.textContent && !acts.children.length) r.querySelector('.wtl')?.remove();
      return r;
    }),
  );
  if (!wts.length) gq('#gwt').replaceChildren(el(html`<p class="lh">${t('tasks.noneUseNewTask')}</p>`));
}

/* ---------- task operations ---------- */

/** First line of the commit message for what is staged in the task, by Claude ('' if not possible). */
async function taskCommitMessage(w: Worktree): Promise<string> {
  const [diff, log] = await Promise.all([
    run('git', ['diff', '--cached'], w.path, 60000),
    run('git', ['log', '-n', '10', '--format=%s'], w.path),
  ]);
  try {
    // If it takes long, the default message.
    const text = await platform.sample(taskCommitPrompt(getLocale(), log.out, diff.out), {
      modelTier: 'quick',
      timeout: 15000,
    });
    return (text.trim().split('\n')[0] ?? '').replace(/^[`"']+|[`"']+$/g, '');
  } catch {
    return '';
  }
}

/** Where the task and the main branch met (from the task's folder). */
const mergeBase = async (w: Worktree, main: Worktree) =>
  (await run('git', ['merge-base', main.branch, 'HEAD'], w.path)).out.trim();
const gitIn = (dir: string, args: string[], timeout?: number) =>
  run('git', ['-c', 'core.quotepath=off', ...args], dir, timeout);

/** A task's changes against the main branch: what it has in commits and what it has not saved yet. */
async function showTaskDiff(w: Worktree, main: Worktree): Promise<void> {
  const vars = { branch: branchOf(w), main: main.branch };
  const d = openView(
    { path: `${branchOf(w)} → ${main.branch}`, kind: 'task' },
    t('tasks.taskCompared', vars),
  );
  paintDiff({ out: t('common.loading') }, true, d);
  const mb = await mergeBase(w, main);
  if (!mb) return paintDiff({ err: t('tasks.cantFindCommonAncestor', vars) }, true, d);
  const [stat, diff, news] = await Promise.all([
    gitIn(w.path, ['diff', '--stat', mb]),
    gitIn(w.path, ['diff', mb], 60000),
    gitIn(w.path, ['ls-files', '--others', '--exclude-standard']),
  ]);
  const extra = news.out.trim()
    ? `\n${t('tasks.newUntrackedFiles')}\n${lines(news.out)
        .map((f) => `  + ${f}`)
        .join('\n')}\n`
    : '';
  const out = [stat.out.trim(), extra, diff.out].filter(Boolean).join('\n');
  paintDiff(out.trim() ? { out } : { err: t('tasks.taskHasNoChanges', vars) }, false, d);
}

/** Merges the task's branch into main (in the main folder); with conflicts it leaves things as they were. */
async function mergeTask(
  w: Worktree,
  main: Worktree,
  push = false,
): Promise<{ ok: boolean; pushed: boolean }> {
  G.confirm = null;
  const vars = { branch: branchOf(w), main: main.branch };
  if ((await run('git', ['status', '--porcelain'], w.path)).out.trim()) {
    msg(t('tasks.taskHasUncommittedChanges', vars), true);
    renderGit();
    return { ok: false, pushed: false };
  }
  msg(t('tasks.mergingInto', vars));
  const r = await run('git', ['merge', '--no-edit', w.branch], main.path, 120000);
  // { ok: merged, pushed: uploaded }; if the push fails it says so and the task stays.
  let pushed = false;
  if (!r.code && push) {
    msg(t('tasks.mergedPushing', vars));
    const up = !(await run('git', ['rev-parse', '--abbrev-ref', '@{upstream}'], main.path)).code;
    const p = await run('git', up ? ['push'] : ['push', '-u', 'origin', main.branch], main.path, 120000);
    pushed = !p.code;
    if (p.code) msg(t('tasks.mergedButCouldntPush', { error: gitError(p, 1) }), true);
  } else if (!r.code) msg(t('tasks.mergedInto', vars));
  else if (/CONFLICT/.test(r.out + r.err)) {
    await run('git', ['merge', '--abort'], main.path);
    msg(t('tasks.conflictNothingWasChanged', vars), true);
  } else if (/would be overwritten/.test(r.err + r.out)) {
    msg(t('tasks.mainFolderHasUncommitted', vars), true);
  } else msg(gitError(r) || t('tasks.couldntMerge'), true);
  gitChanged();
  return { ok: !r.code && (!push || pushed), pushed };
}

/** Finishing a task in one step: commit what is pending, merge (and push), remove folder and branch. */
async function finishTask(w: Worktree, main: Worktree, push = false): Promise<void> {
  G.confirm = null;
  const vars = { branch: branchOf(w), main: main.branch };
  if ((await run('git', ['status', '--porcelain'], w.path)).out.trim()) {
    msg(t('tasks.finishingCommittingPendingChanges', vars));
    await run('git', ['add', '-A'], w.path);
    const m = (await taskCommitMessage(w)) || t('tasks.changesFromTask', vars);
    const c = await run('git', ['commit', '-m', m], w.path);
    if (c.code) {
      msg(gitError(c, 1), true);
      return gitChanged();
    }
  }
  // Not merged (or not pushed, when asked): the task and the error message stay.
  const m = await mergeTask(w, main, push);
  if (!m.ok) return;
  if (await removeWorktree(w, false, true))
    msg(m.pushed ? t('tasks.taskFinishedMergedInto2', vars) : t('tasks.taskFinishedMergedInto', vars));
}

/** Removing a worktree, explaining the two usual cases: locked, or with uncommitted changes. */
async function removeWorktree(w: Worktree, force: boolean, quiet = false): Promise<boolean> {
  G.confirm = null;
  if (same(w.path, repo()?.mainWt?.path ?? '')) {
    msg(t('tasks.repositorysMainFolderCant'), true);
    renderGit();
    return false;
  }
  G.removing.add(w.path);
  G.drawn = '';
  renderGit();
  try {
    return await removeWorktreeNow(w, force, quiet);
  } finally {
    G.removing.delete(w.path);
    gitChanged();
  }
}

/** Folder-in-use errors (Windows takes a moment to release it once the tab's process exits). */
const BUSY_DIR =
  /Permission denied|Directory not empty|Invalid argument|being used|resource busy|Access is denied/i;

async function removeWorktreeNow(w: Worktree, force: boolean, quiet: boolean): Promise<boolean> {
  if (!quiet) msg(t('tasks.removingWorktree'));
  // Tabs open in the task close first (Claude locks it while using it); it was confirmed already.
  const open = S.tabs.filter((x) => inside(x.lastCwd || x.cwd, w.path, S.plat));
  let f = force;
  if (open.length) {
    for (const x of open) close(x, true);
    await sleep(1500); // on Windows the folder stays in use until the process exits
    f ||= w.locked != null;
  }
  let r = await git(['worktree', 'remove', ...(f ? ['-f', '-f'] : []), w.path], 60000);
  for (let i = 0; i < 5 && r.code && BUSY_DIR.test(r.err + r.out); i++) {
    await sleep(1000);
    // Half deleted already: what is left counts as uncommitted changes, so force it.
    r = await git(['worktree', 'remove', '-f', ...(f ? ['-f'] : []), w.path], 60000);
  }
  // The folder is gone but git still lists it: prune the record and count it as removed.
  if (r.code && !(await platform.fs.exists(w.path).catch(() => true))) {
    await git(['worktree', 'prune']);
    r = { code: 0, out: '', err: '' };
  }
  const err = (r.err || r.out).trim();
  if (!r.code) {
    G.wtForce.delete(w.path);
    // The branch is deleted only if merged (-d): otherwise it is kept so no work is lost.
    const del = w.branch ? await git(['branch', '-d', w.branch]) : { code: 1 };
    msg(
      !del.code
        ? t('tasks.taskRemovedBranchDeleted', { branch: w.branch })
        : !w.branch
          ? t('tasks.taskRemoved')
          : t('tasks.taskRemovedBranchIsnt', {
              branch: w.branch,
            }),
    );
  } else if (/locked/i.test(err))
    msg(t('tasks.lockedClaudeSessionProbably', { reason: w.locked ? ` (${w.locked})` : '' }), true);
  else if (/modified or untracked/i.test(err)) {
    G.wtForce.add(w.path);
    msg(t('tasks.hasUncommittedChangesForcing'), true);
  } else msg(err.split('\n').slice(-3).join('\n') || t('common.error'), true);
  return !r.code;
}

/* ---------- reviews ---------- */

let reviewCtl: AbortController | null = null;
let reviewTitle = '';

/** Review by Claude: the result shows in the viewer as markdown, with file:line links. */
async function reviewDiff(
  title: string,
  root: string,
  diff: string,
  news: string[],
  target: ViewDoc['target'] = null,
): Promise<void> {
  if (reviewCtl) {
    reviewCtl.abort();
    if (reviewTitle === title) return;
  }
  if (!diff.trim() && !news.length) return msg(t('tasks.thereAreNoChanges'), true);
  // One tab per review; repeating the same one replaces it.
  const d = openView(
    {
      path: 'revision.md',
      kind: 'review',
      key: `review\0${title}`,
      root,
      target,
      tab: target ? null : S.active,
    },
    title,
  );
  paintDiff({ out: t('tasks.claudeReviewingChanges') }, true, d);
  const ctl = new AbortController();
  reviewCtl = ctl;
  reviewTitle = title;
  let last = 0;
  // If the tab changed meanwhile, it is kept for when you come back to it.
  const show = (text: string) => paintDiff({ out: text }, true, d);
  try {
    // Sonnet: reviews well and much faster than the default model (often Opus).
    const text = await platform.sample(reviewPrompt(getLocale(), diff, news), {
      modelTier: 'review',
      timeout: 300000,
      signal: ctl.signal,
      onText: (tab) => {
        if (Date.now() - last > 300) {
          last = Date.now();
          show(tab);
        }
      },
    });
    d.review = text; // before painting: shows "Let Claude fix it"
    show(text);
  } catch (e) {
    if ((e as { name?: string })?.name !== 'AbortError')
      show(t('tasks.couldntReview', { error: sampleError(e) }));
  } finally {
    if (reviewCtl === ctl) reviewCtl = null;
  }
}

export async function reviewLocal(): Promise<void> {
  const st = repo();
  if (!st) return;
  const [d, n] = await Promise.all([
    git(['diff', 'HEAD']),
    git(['ls-files', '--others', '--exclude-standard']),
  ]);
  void reviewDiff(t('tasks.reviewChanges', { branch: st.branch }), st.root, d.out, lines(n.out));
}

async function reviewTask(w: Worktree, main: Worktree): Promise<void> {
  const mb = await mergeBase(w, main);
  if (!mb) return msg(t('tasks.cantFindCommonAncestor', { branch: branchOf(w), main: main.branch }), true);
  const [d, n] = await Promise.all([
    gitIn(w.path, ['diff', mb], 60000),
    gitIn(w.path, ['ls-files', '--others', '--exclude-standard']),
  ]);
  void reviewDiff(t('tasks.reviewTask', { branch: branchOf(w) }), w.path, d.out, lines(n.out), {
    w: { path: w.path, branch: w.branch },
    main: { path: main.path, branch: main.branch },
  });
}

/** Sends the review to the Claude session that made the changes: the task's tab (or a new one) or the active one. */
export async function fixReview(): Promise<void> {
  const d = V.diff;
  if (!d?.review) return;
  const text = `${t('tasks.fixTheseProblemsFound')}\n\n${reviewForClaude(d.review)}`;
  let tab: Tab | null | undefined = d.tab;
  const target = d.target;
  if (target) tab = S.tabs.find((x) => !x.dead && same(x.lastCwd || x.cwd, target.w.path));
  if (tab && !tab.dead) {
    select(tab);
    send(text);
  } else if (target) {
    // The review's text comes from the diff: on the command line it could break the quoting or be
    // too long (cmd.exe: 8191 characters); it goes in a file and Claude reads it.
    const file = `${S.tmp.replace(/\\/g, '/')}/brisa/revision-${Date.now().toString(36)}.md`;
    try {
      await platform.fs.mkdir(file.slice(0, file.lastIndexOf('/')), true).catch(() => {});
      await platform.fs.write(file, text);
    } catch (e) {
      return msg(String((e as { message?: unknown })?.message ?? e), true);
    }
    void launch(target.w.path, 'restore', {
      prompt: t('tasks.readFixProblemsCode', { file }),
      task: target.w.branch,
      near: target.main.path,
    });
  } else return msg(t('tasks.tabReviewedNoLonger'), true);
  byId('gdfix').hidden = true;
  msg(t('tasks.reviewSentClaude'));
}

export function initTasks(): void {
  gq('#gwtn').onclick = askWorktree;
}
