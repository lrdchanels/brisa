// Attachments (paste, drop, the Attach chip), clickable paths in terminal output, image previews
// on hover, and the terminal's right click (copy with a selection, paste without).
// In the app, dropped and chosen files are attached by their own path; only pasted images (which
// have no file) are saved to a temporary folder first.

import { t } from '../i18n';
import { linkable } from '../lib/icons';
import { attachedPieces, attachName, IMG, mimeOf, pathsIn } from '../lib/links';
import { base, quotePath, resolvePath } from '../lib/paths';
import { platform } from '../platform';
import { byId, S } from '../state';
import type { IBufferLine, ILink, Terminal } from '../ui/libs';
import { toast } from '../ui/toast';
import { revealAbs } from './explorer';
import { copySel, pasteClip } from './terminal';
import { hideDrop, V, viewDropped, viewFile } from './viewer';

const sep = () => (S.plat === 'win32' ? '\\' : '/');

/** Recently attached paths, to recognise them even when Claude Code splits them over rows. */
const attached: string[] = [];

/** Claude Code attaches a file when it gets its path: the paths are typed into the tab. */
export function attachPaths(paths: string[], tab = S.active): void {
  if (!tab || tab.dead || !paths.length) return;
  attached.unshift(...paths);
  attached.length = Math.min(attached.length, 20);
  void tab.pty?.write(`${paths.map(quotePath).join(' ')} `).catch(() => {});
  if (tab === S.active) tab.term.focus();
}

/** Contents without a file of their own (pasted images, the browser build): saved in a temporary
 *  folder and that path attached. */
export async function attach(files: File[]): Promise<void> {
  const tab = S.active;
  if (!tab || tab.dead || !files.length) return;
  const dir = `${S.tmp}${sep()}brisa`;
  await platform.fs.mkdir(dir, true).catch(() => {});
  const paths: string[] = [];
  for (const f of files) {
    const path = `${dir}${sep()}${Date.now().toString(36)}-${attachName(f.name, f.type)}`;
    try {
      await platform.fs.write(path, new Uint8Array(await f.arrayBuffer()));
      paths.push(path);
    } catch (e) {
      const error = String((e as { message?: unknown })?.message ?? e);
      if (!tab.dead)
        tab.term.write(`\r\n\x1b[31m${t('attach.couldntAttach', { name: f.name, error })}\x1b[0m\r\n`);
    }
  }
  attachPaths(paths, tab);
}

/** The Attach chip: in the app a native dialog gives the files' own paths; in the browser, the
 *  file input (copies). */
export async function pickAttach(): Promise<void> {
  if (!platform.isApp) return byId('filein').click();
  attachPaths(await platform.pickPaths(t('attach.chooseFiles')).catch(() => []));
}

/** Temporary attachments (pasted images) older than `days` are deleted. */
export async function cleanTemp(days: number): Promise<void> {
  const dir = `${S.tmp}${sep()}brisa`;
  const files = await platform.fs.readdir(dir).catch(() => []);
  await Promise.all(
    files.map(async (f) => {
      const p = dir + sep() + f.name;
      const st = await platform.fs.stat(p).catch(() => null);
      if (st?.isFile && st.mtimeMs < Date.now() - days * 864e5) await platform.fs.rm(p).catch(() => {});
    }),
  );
}

/* ---------- image preview ---------- */

let peekFor: string | null = null;
/** When the preview comes from a terminal link: its terminal and range. */
let peekLink: { term: Terminal; range: ILink['range'] } | null = null;

export async function showPeek(path: string, ev: MouseEvent, link: typeof peekLink = null): Promise<void> {
  const peek = byId('peek');
  peekFor = path;
  peekLink = link;
  try {
    const st = await platform.fs.stat(path);
    if (!st.isFile || st.size > 15e6) throw new Error('not an image');
    const img = peek.querySelector('img');
    if (!img) return;
    // The terminal repeats hover on redraw: if it is this image already, it is not read again.
    if (peek.dataset.path !== path) {
      const data = await platform.fs.readBase64(path);
      if (peekFor !== path) return;
      img.src = `data:${mimeOf(path)};base64,${data}`;
      peek.dataset.path = path;
      // With the image loaded its size is known, so it never goes off the window.
      await img.decode().catch(() => {});
    }
    if (peekFor !== path) return;
    const caption = peek.querySelector('span');
    if (caption) caption.textContent = base(path);
    peek.hidden = false;
    placePeek(ev);
  } catch {
    if (peekFor === path) hidePeek();
  }
}

function placePeek(ev: MouseEvent): void {
  const peek = byId('peek');
  const x = Math.min(ev.clientX + 16, innerWidth - peek.offsetWidth - 8);
  const y = Math.min(ev.clientY + 16, innerHeight - peek.offsetHeight - 8);
  peek.style.left = `${Math.max(8, x)}px`;
  peek.style.top = `${Math.max(8, y)}px`;
}

export function hidePeek(): void {
  peekFor = null;
  peekLink = null;
  byId('peek').hidden = true;
}

// Claude Code redraws its box non-stop and xterm does not always report leaving the link: whether
// the mouse is still over it is checked by hand; if it is, the preview follows it.
function cellAt(term: Terminal, e: MouseEvent) {
  const screen = term.element?.querySelector('.xterm-screen');
  if (!screen) return { x: 0, y: 0 };
  const r = screen.getBoundingClientRect();
  return {
    x: Math.floor((e.clientX - r.left) / (r.width / term.cols)) + 1,
    y: Math.floor((e.clientY - r.top) / (r.height / term.rows)) + 1 + term.buffer.active.viewportY,
  };
}

const inRange = (c: { x: number; y: number }, { start, end }: ILink['range']) =>
  (c.y > start.y || (c.y === start.y && c.x >= start.x)) && (c.y < end.y || (c.y === end.y && c.x <= end.x));

/* ---------- paths in terminal output ---------- */

// Are they files? One call to Rust per line and a cache (what exists, 60 s; what does not, 10 s,
// in case Claude creates it right away); the oldest are forgotten past 1000.
const seen = new Map<string, { ok: boolean; at: number }>();
async function filesAmong(paths: string[]): Promise<boolean[]> {
  const now = Date.now();
  const ask = [
    ...new Set(
      paths.filter((p) => {
        const c = seen.get(p);
        return !c || now - c.at > (c.ok ? 60000 : 10000);
      }),
    ),
  ];
  if (ask.length) {
    const res = await platform.fs.areFiles(ask).catch(() => ask.map(() => false));
    ask.forEach((p, i) => {
      seen.delete(p);
      seen.set(p, { ok: !!res[i], at: now });
    });
    while (seen.size > 1000) {
      const first = seen.keys().next().value;
      if (first === undefined) break;
      seen.delete(first);
    }
  }
  return paths.map((p) => !!seen.get(p)?.ok);
}

interface BufferLike {
  getLine(y: number): IBufferLine | undefined;
}

/** A row and the rows it wraps over, as one string, with the first row's index. */
function logicalLine(buf: BufferLike, row: number): { text: string; a: number } {
  let a = row;
  let b = row;
  while (a > 0 && buf.getLine(a)?.isWrapped) a--;
  while (buf.getLine(b + 1)?.isWrapped) b++;
  let text = '';
  for (let r = a; r <= b; r++) text += buf.getLine(r)?.translateToString(r === b) ?? '';
  return { text, a };
}

/** Image → hover preview and click to open; anything else → click to see it in the viewer (at its line
 *  with :N). Ctrl+click (⌘ on macOS) shows it in the file explorer. */
export function pathLinks(term: Terminal): void {
  term.registerLinkProvider({
    async provideLinks(y, cb) {
      const buf = term.buffer.active;
      const { text, a } = logicalLine(buf, y - 1);
      const cols = term.cols;
      const pos = (off: number) => ({ x: (off % cols) + 1, y: a + Math.floor(off / cols) + 1 });
      const cwd = S.active?.lastCwd || S.active?.cwd || '~';
      const found: { p: string; line: number; abs: string; range: ILink['range'] }[] = [];
      for (const m of pathsIn(text)) {
        const start = pos(m.index);
        const end = pos(m.index + m.length - 1);
        if (start.y > y || end.y < y || !linkable(m.path)) continue;
        found.push({ p: m.path, line: m.line, abs: resolvePath(m.path, cwd), range: { start, end } });
      }
      const ok = found.length ? await filesAmong(found.map((f) => f.abs)) : [];
      const hits = found.filter((_f, i) => ok[i]);
      const row = buf.getLine(y - 1)?.translateToString(true) ?? '';
      for (const piece of attachedPieces(row, attached)) {
        const range = { start: { x: piece.at + 1, y }, end: { x: piece.at + piece.length, y } };
        if (!hits.some((h) => h.range.start.y === y && h.range.start.x === range.start.x))
          hits.push({ p: piece.path, line: 0, abs: piece.path, range });
      }
      const links: ILink[] = hits.map((f) => ({
        text: f.p,
        range: f.range,
        decorations: { underline: true, pointerCursor: true },
        hover: (e) => {
          if (IMG.test(f.abs)) void showPeek(f.abs, e, { term, range: f.range });
        },
        leave: hidePeek,
        activate: (e) => {
          // Ctrl+click (⌘ on macOS): where it is, in the file explorer.
          if (S.isMac ? e.metaKey : e.ctrlKey) {
            void revealAbs(f.abs).then((ok) => ok || toast(t('explorer.outsideProject'), 'error'));
            return;
          }
          if (IMG.test(f.abs)) void platform.openPath(f.abs).catch(() => {});
          else void viewFile(f.abs, f.line, f.p);
        },
      }));
      cb(links.length ? links : undefined);
    },
  });
}

/* ---------- drop, paste, right click ---------- */

const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');

export function initLinks(): void {
  const stage = byId('stage');
  const gdiff = byId('gdiff');
  const fileIn = byId<HTMLInputElement>('filein');
  fileIn.onchange = () => {
    void attach([...(fileIn.files ?? [])]);
    fileIn.value = '';
  };
  // Dropped on the terminal: attached; on the viewer (or with Shift on the terminal): opened in
  // the viewer, each file in its own tab.
  stage.addEventListener('dragover', (e) => {
    if (!S.active || !hasFiles(e)) return;
    e.preventDefault();
    stage.classList.toggle('see', e.shiftKey);
    stage.classList.toggle('drop', !e.shiftKey);
  });
  stage.addEventListener('dragleave', () => stage.classList.remove('drop', 'see'));
  stage.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files ?? [])];
    if (!S.active || !files.length) return;
    e.preventDefault();
    stage.classList.remove('drop', 'see');
    if (e.shiftKey) for (const f of files) void viewDropped(f);
    else void attach(files);
  });
  gdiff.addEventListener('dragover', (e) => {
    if (S.active && hasFiles(e)) e.preventDefault();
  });
  gdiff.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files ?? [])];
    if (!S.active || !files.length) return;
    e.preventDefault();
    for (const f of files) void viewDropped(f);
  });
  // While a file is dragged over the window the viewer shows as a drop zone (even closed);
  // dragenter/dragleave arrive for every element crossed: counted to know when it leaves.
  let dragDepth = 0;
  const endDrag = () => {
    dragDepth = 0;
    // Opened only for the drop and nothing dropped in it: closed again.
    if (V.dragShown && !V.vt.length) gdiff.hidden = true;
    hideDrop();
  };
  const startDrag = () => {
    V.dragShown = gdiff.hidden === true;
    gdiff.hidden = false;
    gdiff.classList.add('see');
    byId('gddrop').hidden = false;
  };
  document.addEventListener('dragenter', (e) => {
    if (!S.active || !hasFiles(e) || dragDepth++) return;
    startDrag();
  });
  // In the app the webview's drop handler gives the dropped files' own paths (the HTML5 events
  // above don't fire for files from outside): on the viewer each opens in a tab, on the terminal
  // they are attached as they are, without copies.
  let dragging = false;
  const zone = (x: number, y: number) => document.elementFromPoint(x, y)?.closest('#stage, #gdiff')?.id;
  platform.onFileDrop((e) => {
    if (e.type === 'enter') {
      dragging = !!S.active;
      if (dragging) startDrag();
      return;
    }
    if (!dragging) return;
    if (e.type === 'over') {
      stage.classList.toggle('drop', zone(e.x, e.y) === 'stage');
      return;
    }
    dragging = false;
    stage.classList.remove('drop', 'see');
    const where = e.type === 'drop' ? zone(e.x, e.y) : undefined;
    if (where === 'gdiff') for (const p of e.paths) void viewFile(p, 0, base(p));
    else if (where === 'stage') attachPaths(e.paths);
    endDrag();
  });
  document.addEventListener('dragleave', (e) => {
    if (hasFiles(e) && dragDepth && !--dragDepth) endDrag();
  });
  // Dropping outside the zones does not open the file in the window (it would replace the app).
  document.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (!(e.target as Element).closest?.('#stage, #gdiff') && e.dataTransfer)
      e.dataTransfer.dropEffect = 'none';
  });
  document.addEventListener('drop', (e) => {
    if (hasFiles(e)) e.preventDefault();
    endDrag();
  });
  stage.addEventListener(
    'paste',
    (e) => {
      const imgs = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
      if (imgs.length) {
        e.preventDefault();
        e.stopPropagation();
        void attach(imgs);
      }
    },
    true,
  );
  // The right button never reaches xterm: with mouse mode on (Claude Code) it would be passed to
  // the program, which would paste by itself, and the text would end up pasted twice.
  stage.addEventListener(
    'mousedown',
    (e) => {
      if (e.button === 2 && (e.target as Element).closest('.xterm')) e.stopPropagation();
    },
    true,
  );
  // Right click in the terminal, as in Windows Terminal: with a selection it copies; without, pastes.
  stage.addEventListener('contextmenu', (e) => {
    if (!(e.target as Element).closest('.xterm')) return;
    e.preventDefault();
    if (S.active?.term.hasSelection()) copySel(true);
    else void pasteClip(attach);
  });
  stage.addEventListener('mousemove', (e) => {
    if (!peekLink) return;
    if (!inRange(cellAt(peekLink.term, e), peekLink.range)) return hidePeek();
    if (!byId('peek').hidden) placePeek(e);
  });
  for (const ev of ['mouseleave', 'wheel', 'keydown'])
    stage.addEventListener(
      ev,
      () => {
        if (peekLink) hidePeek();
      },
      { passive: true },
    );
}
