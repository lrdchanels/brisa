// Path helpers shared by the terminal, git panel, explorer and viewer. Pure: the OS comes in as
// an argument. Paths use "/" inside the UI; Windows paths are compared case-insensitively.

import type { OsName, ShellKind } from '../platform/types';

/** Last segment of a path ("a/b/" → "b"). */
export const base = (p: string): string =>
  p
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() || p;

/** Without trailing separators ("/" stays "/"). */
export const trim = (p: string): string => (p === '/' ? p : p.replace(/[\\/]+$/, '') || '/');

/** "a/b/c" → ["a/b/", "c"]; without a separator the folder is "~/". */
export function split(v: string): [string, string] {
  const i = Math.max(v.lastIndexOf('/'), v.lastIndexOf('\\'));
  return i < 0 ? ['~/', v] : [v.slice(0, i + 1), v.slice(i + 1)];
}

/** The folder above `p` (with a trailing "/"); "~" is resolved with `home`. */
export function parent(p: string, home: string | null): string {
  let x = trim(p);
  if (x === '~') x = home || x;
  const d = split(x)[0];
  return d === `${x}/` ? x : d;
}

/** Comparable form: forward slashes, lower case on Windows. */
export const normP = (p: string, os: OsName): string => {
  const x = p.replace(/\\/g, '/');
  return os === 'win32' ? x.toLowerCase() : x;
};

export const samePath = (a: string, b: string, os: OsName): boolean =>
  trim(normP(a, os)) === trim(normP(b, os));

/** Is `p` inside `dir` (or `dir` itself)? With a trailing "/": …/feat-ab is not inside …/feat-a. */
export const inside = (p: string, dir: string, os: OsName): boolean =>
  `${trim(normP(p, os))}/`.startsWith(`${trim(normP(dir, os))}/`);

/** OSC 7 payload (file://host/path) → a local path; on Windows /C:/x and Git Bash's /c/x → C:/x. */
export function osc7(data: string, os: OsName): string {
  const m = data.match(/^file:\/\/[^/]*(\/.*)$/);
  if (!m?.[1]) return '';
  let p = m[1];
  if (/%[0-9a-f]{2}/i.test(p)) {
    try {
      p = decodeURIComponent(p);
    } catch {}
  }
  p = p.replace(/\\/g, '/'); // cmd sends C:\x
  if (os === 'win32') p = p.replace(/^\/([A-Za-z]):?(?=\/|$)/, (_x, d: string) => `${d.toUpperCase()}:`);
  return p;
}

/** One argument on one line, quoted for the tab's shell. */
export function shellQuote(s: string, kind: ShellKind): string {
  // PowerShell also closes single quotes with typographic ones (‘ ’ ‚ ‛): straightened and doubled.
  if (kind === 'pwsh') return `'${s.replace(/["‘’‚‛]/g, "'").replace(/'/g, "''")}'`;
  if (kind === 'cmd') return `"${s.replace(/"/g, "'")}"`;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Quotes a path typed into a terminal when it needs it. */
export const quotePath = (p: string): string => (/[\s'"()&]/.test(p) ? `"${p}"` : p);

export const isAbsolute = (p: string): boolean => /^([~/]|[A-Za-z]:[\\/])/.test(p);

/** A path from terminal output, relative to the tab's folder unless absolute. */
export const resolvePath = (p: string, cwd: string): string =>
  isAbsolute(p) ? p : `${cwd}/${p.replace(/^\.\//, '')}`;

/** The repository a folder belongs to; in a task folder (<repo>-worktrees/<task>), the original repo. */
export function repoName(project: string): string {
  const p = project.replace(/[\\/]+$/, '');
  const m = p.match(/([^\\/]+)-worktrees[\\/][^\\/]+$/);
  return m?.[1] ?? base(p);
}

/** Claude Code keeps conversations in ~/.claude/projects/<path with non-alphanumerics as "-">:
 *  compared without separators, so it does not depend on how each version encodes them. */
export const projectKey = (p: string): string => p.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();

/** "Arregla el login" → "arregla-el-login" (accents dropped, at most five words). */
export const slug = (text: string): string =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .split('-')
    .slice(0, 5)
    .join('-');
