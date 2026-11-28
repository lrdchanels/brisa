// Parsers for git's machine-readable output and the rules for naming task branches. Pure.

import { base, slug } from './paths';

export interface GitFile {
  path: string;
  /** Status letter: M, A, D, R, U, ? … */
  s: string;
}

export interface GitStatus {
  root: string;
  name: string;
  /** Empty when HEAD is detached (see `detached`). */
  branch: string;
  detached: boolean;
  upstream: string;
  /** Current commit, or "(initial)" before the first commit. */
  oid: string;
  ahead: number;
  behind: number;
  staged: GitFile[];
  changed: GitFile[];
  untracked: GitFile[];
  /** Distinct paths with any change. */
  count: number;
  raw: string;
}

/** `git status --porcelain=v2 --branch -z`: branch, upstream, ahead/behind, oid and changes. */
export function parseStatus(out: string, root: string): GitStatus {
  const st: GitStatus = {
    root,
    name: base(root),
    branch: '',
    detached: false,
    upstream: '',
    oid: '',
    ahead: 0,
    behind: 0,
    staged: [],
    changed: [],
    untracked: [],
    count: 0,
    raw: out,
  };
  // The n-th field onwards (the path may contain spaces).
  const from = (l: string, n: number) => {
    let i = -1;
    for (let k = n; k > 0; k--) i = l.indexOf(' ', i + 1);
    return l.slice(i + 1);
  };
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const l = parts[i] ?? '';
    if (l.startsWith('# branch.oid ')) st.oid = l.slice(13);
    else if (l.startsWith('# branch.head ')) {
      const h = l.slice(14);
      st.detached = h === '(detached)';
      st.branch = st.detached ? '' : h;
    } else if (l.startsWith('# branch.upstream ')) st.upstream = l.slice(18);
    else if (l.startsWith('# branch.ab ')) {
      const m = l.match(/\+(\d+) -(\d+)/);
      if (m) {
        st.ahead = Number(m[1]);
        st.behind = Number(m[2]);
      }
    } else if (l.startsWith('? ')) st.untracked.push({ path: l.slice(2), s: '?' });
    else if (/^[12u] /.test(l)) {
      const xy = l.slice(2, 4);
      const path = from(l, l[0] === '1' ? 8 : l[0] === '2' ? 9 : 10);
      if (l[0] === '2') i++; // renamed: the next field is the source path
      if (l[0] === 'u') {
        st.changed.push({ path, s: 'U' });
        continue;
      }
      if (xy[0] !== '.') st.staged.push({ path, s: xy[0] ?? '' });
      if (xy[1] !== '.') st.changed.push({ path, s: xy[1] ?? '' });
    }
  }
  st.count = new Set([...st.staged, ...st.changed, ...st.untracked].map((f) => f.path)).size;
  return st;
}

export type FileMark = 'new' | 'mod' | 'del';

/** Per path, the change the explorer shows: new beats modified, deleted beats both. */
export function fileMarks(st: Pick<GitStatus, 'staged' | 'changed' | 'untracked'>): Record<string, FileMark> {
  const m: Record<string, FileMark> = {};
  for (const f of st.untracked) m[f.path] = 'new';
  for (const f of [...st.staged, ...st.changed]) {
    const c: FileMark = f.s === 'D' ? 'del' : f.s === 'A' ? 'new' : 'mod';
    if (m[f.path] !== 'new' || c === 'del') m[f.path] = c;
  }
  return m;
}

const RANK: Record<FileMark, number> = { del: 1, new: 2, mod: 3 };

/** Each folder takes the colour of the most important change inside it. */
export function folderMarks(marks: Record<string, FileMark>): Record<string, FileMark> {
  const out: Record<string, FileMark> = {};
  for (const [p, c] of Object.entries(marks)) {
    let d = p;
    for (let i = d.lastIndexOf('/'); i > 0; i = d.lastIndexOf('/')) {
      d = d.slice(0, i);
      const cur = out[d];
      if (RANK[c] > (cur ? RANK[cur] : 0)) out[d] = c;
    }
  }
  return out;
}

export interface Worktree {
  path: string;
  /** Empty for a detached worktree. */
  branch: string;
  /** null: not locked; a string (maybe empty): the lock reason. */
  locked: string | null;
  /** Commits ahead of the main branch and files with uncommitted changes (filled in later). */
  ahead?: number;
  dirty?: number;
}

/** `git worktree list --porcelain`; the repository's main folder is always first. */
export function parseWorktrees(out: string): Worktree[] {
  return out
    .split('\n\n')
    .map((b) => ({
      path: b.match(/^worktree (.+)$/m)?.[1] ?? '',
      branch: b.match(/^branch refs\/heads\/(.+)$/m)?.[1] ?? '',
      locked: b.match(/^locked(?: (.*))?$/m)?.[1] ?? (/^locked/m.test(b) ? '' : null),
    }))
    .filter((w) => w.path);
}

export interface LogEntry {
  hash: string;
  subject: string;
  when: string;
}

/** `git log --format=%h%x09%s%x09%cr`. */
export const parseLog = (out: string): LogEntry[] =>
  out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [hash = '', subject = '', when = ''] = l.split('\t');
      return { hash, subject, when };
    });

/** `git show --name-status`: the status letter and the (new) path of each file. */
export const parseNameStatus = (out: string): GitFile[] =>
  out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const p = l.split('\t');
      return { s: (p[0] ?? '')[0] ?? '', path: p[p.length - 1] ?? '' };
    });

/** Branch prefix from what the task asks for (Spanish or English); feat/ by default. */
const BRANCH_KINDS: [string, RegExp][] = [
  ['fix/', /\b(arregl|corrig|solucion|fix|bug|error|fallo)/],
  ['refactor/', /\b(refactor|reorganiz|limpi|simplific|clean)/],
  ['docs/', /\b(doc|readme|comenta)/],
  ['test/', /\b(test|prueba)/],
  ['chore/', /\b(dependencia|bump|chore|actualiza (las )?(dependencias|librerias|paquetes))/],
];

export function branchKind(task: string): string {
  const plain = task.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  return BRANCH_KINDS.find(([, re]) => re.test(plain))?.[0] ?? 'feat/';
}

/** A branch name for a task, instantly and without asking Claude. */
export const branchName = (task: string, fallback: string): string =>
  branchKind(task) + (slug(task) || fallback);

/** The worktree folder for a branch: next to the repo, in <repo>-worktrees/. */
export const taskDir = (root: string, branch: string): string =>
  `${root}-worktrees/${branch.replace(/[\\/]+/g, '-')}`;

/** Local configuration git does not copy into a new worktree (.env…). */
export const LOCAL_FILE =
  /(^|\/)(\.env(\.[\w.-]+)?|[\w.-]+\.local(\.\w+)?|auth\.json|local\.settings\.json)$/;

/** Last lines of a failed git command, for a message. */
export const gitError = (r: { out: string; err: string }, lines = 3): string =>
  (r.err || r.out).trim().split('\n').slice(-lines).join('\n');
