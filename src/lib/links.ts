// Finding file paths in terminal output, also when a line wraps over several rows. Pure: the
// terminal buffer is read in views/links.ts.

/** "quoted path.ext":N, or a bare path with an extension and an optional :line. */
export const PATH_RE =
  /"([^"\n]+\.\w+)"(?::(\d+))?|((?:[A-Za-z]:[\\/]|~\/|\.{0,2}\/)?[\w@.\-/\\]*\w\.[A-Za-z]\w*)(?::(\d+))?/g;

export interface PathMatch {
  path: string;
  line: number;
  /** Offset in the logical line and length of the whole match. */
  index: number;
  length: number;
}

/** Paths in a logical line; skips pieces of URLs (a word character or ":" right before, or "//"). */
export function pathsIn(text: string): PathMatch[] {
  const out: PathMatch[] = [];
  for (const m of text.matchAll(PATH_RE)) {
    const path = m[1] ?? m[3] ?? '';
    const index = m.index ?? 0;
    if (/[\w:]/.test(text[index - 1] ?? '') || path.startsWith('//')) continue;
    out.push({ path, line: Number(m[2] ?? m[4] ?? 0), index, length: m[0].length });
  }
  return out;
}

/**
 * Pieces of recently attached paths on one row: Claude Code's prompt box cuts long paths over
 * several rows without marking them as wrapped. Returns where each piece starts (0-based column)
 * and how long it is. Paths found whole on the row are left to the normal search.
 */
export function attachedPieces(
  row: string,
  attached: readonly string[],
): { path: string; at: number; length: number }[] {
  const out: { path: string; at: number; length: number }[] = [];
  for (const p of attached) {
    if (row.includes(p)) continue;
    const content = row.replace(/^[\s│>"]+|[\s│"]+$/g, '');
    if (content.length >= 6 && p.includes(content)) {
      out.push({ path: p, at: row.indexOf(content), length: content.length });
      continue;
    }
    for (let k = p.length - 1; k >= 6; k--) {
      const end = row.indexOf(p.slice(-k));
      const start = row.lastIndexOf(p.slice(0, k));
      if (end >= 0 && /^[\s│>"]*$/.test(row.slice(0, end))) {
        out.push({ path: p, at: end, length: k });
        break;
      }
      if (start >= 0 && /^[\s│"]*$/.test(row.slice(start + k))) {
        out.push({ path: p, at: start, length: k });
        break;
      }
    }
  }
  return out;
}

/** Does the screen show a question Claude is waiting on? (Used without the hooks.) */
export const ASKS = /Do you want to|Would you like to|❯\s*1\.\s*Yes|\[y\/n\]|\(y\/n\)/i;

/** Claude Code's footer while recording a dictation. */
export const RECORDING = /● REC|listening…|keep holding/;

export const IMG = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
};
export const mimeOf = (path: string): string =>
  MIME[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'image/png';

/** A short, safe name for an attachment (long paths wrap in Claude Code's prompt box). */
export const attachName = (name: string, type: string): string =>
  (name || `pegado.${type.split('/')[1] || 'png'}`).replace(/[^\w.-]+/g, '_').slice(-24);
