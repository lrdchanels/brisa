// Syntax highlighting helpers for the viewer: which highlight.js language a file uses, and how to
// split highlighted HTML into lines that each stand on their own. Pure (the highlighter is passed in).

import { base } from './paths';

const LANG_ALIAS: Record<string, string> = {
  vue: 'xml',
  svelte: 'xml',
  htm: 'xml',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  tsx: 'typescript',
  php: 'php-template',
  phtml: 'php-template',
};

/** Files recognised by name, not by extension. */
const NAME_LANG: Record<string, string> = {
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  makefile: 'makefile',
  '.htaccess': 'apache',
  'httpd.conf': 'apache',
  'nginx.conf': 'nginx',
  'build.gradle': 'gradle',
};

/** The language for a path, if the highlighter knows it. */
export function langOf(path: string, known: (lang: string) => boolean): string | null {
  const name = base(path).toLowerCase();
  const ext = name.split('.').pop() ?? '';
  const lang =
    NAME_LANG[name] ??
    (name.startsWith('.env')
      ? 'bash'
      : name.startsWith('dockerfile.')
        ? 'dockerfile'
        : (LANG_ALIAS[ext] ?? ext));
  return known(lang) ? lang : null;
}

/** Highlighted HTML may open a <span> on one line and close it on another: close and reopen it
 *  at every line break, so each line is valid on its own. */
export function balanceLines(html: string): string[] {
  const out: string[] = [];
  const open: string[] = [];
  for (const line of html.split('\n')) {
    const prefix = open.join('');
    for (const m of line.matchAll(/<span[^>]*>|<\/span>/g)) {
      if (m[0][1] === '/') open.pop();
      else open.push(m[0]);
    }
    out.push(prefix + line + '</span>'.repeat(open.length));
  }
  return out;
}

export type DiffClass = '' | 'dh' | 'da' | 'dd';

/** Line class in a diff: hunk header, added, deleted. */
export const diffClass = (l: string): DiffClass =>
  l.startsWith('@@')
    ? 'dh'
    : l.startsWith('+') && !l.startsWith('+++')
      ? 'da'
      : l.startsWith('-') && !l.startsWith('---')
        ? 'dd'
        : '';

/**
 * Highlights a diff's code by side: the old side (context and "-") and the new one (context and
 * "+") are highlighted together, two passes instead of one per line. Lines before the first hunk
 * (a task diff's --stat summary and new-file list) are not code. Returns HTML per line index.
 */
export function highlightDiff(
  lines: string[],
  highlight: (code: string) => string[],
): (string | undefined)[] {
  const firstHunk = lines.findIndex((l) => l.startsWith('@@'));
  const isCode = (l: string, i: number) =>
    firstHunk >= 0 && i > firstHunk && /^[+\- ]/.test(l) && !/^(\+\+\+|---) /.test(l);
  const sides = {
    old: { idx: [] as number[], text: [] as string[] },
    new: { idx: [] as number[], text: [] as string[] },
  };
  lines.forEach((l, i) => {
    if (!isCode(l, i)) return;
    if (l[0] !== '+') {
      sides.old.idx.push(i);
      sides.old.text.push(l.slice(1));
    }
    if (l[0] !== '-') {
      sides.new.idx.push(i);
      sides.new.text.push(l.slice(1));
    }
  });
  const html: (string | undefined)[] = [];
  for (const side of [sides.old, sides.new]) {
    const h = highlight(side.text.join('\n'));
    side.idx.forEach((i, k) => {
      html[i] = (lines[i] ?? '')[0] + (h[k] ?? '');
    });
  }
  return html;
}
