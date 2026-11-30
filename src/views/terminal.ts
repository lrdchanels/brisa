// Terminal sessions: launching a tab (xterm + pty), selecting and closing tabs, Claude's working
// state from the output, typing into the active terminal, saving and restoring the open tabs,
// search in the terminal, zoom, copy and paste.

import { t } from '../i18n';
import { keyHandler } from '../keys';
import { ASKS } from '../lib/links';
import { base, osc7, projectKey, repoName, shellQuote } from '../lib/paths';
import { platform } from '../platform';
import { byId, prefs, S, saveConfig, type Tab } from '../state';
import { store } from '../store';
import { FitAddon, SearchAddon, Terminal, WebglAddon, WebLinksAddon } from '../ui/libs';
import { renderChips, renderUsage } from './dock';
import { FX } from './explorer';
import { closeFindIfOpen, findCount } from './find';
import { abortGenerate, fitGcm, G, gitRefresh, gitSoon, renderGit } from './git';
import { pathLinks } from './links';
import { initialNote, notesForSession, renderNotes } from './notes';
import { notify, trayLater } from './notify';
import { paintTab, renderTabs } from './tabs';
import { activateView, closeDiff, reloadViewer, syncWatch, V } from './viewer';

const CMDS = {
  claude: 'claude',
  continue: 'claude --continue',
  resume: 'claude --resume',
  shell: '',
} as const;
export type LaunchMode = keyof typeof CMDS | 'restore';

/** Ctrl+E (end of line) + Ctrl+U (delete to start) + backspace, repeated for multi-line input. */
export const WIPE = '\x05\x15\x7f'.repeat(20);

/* ---------- look ---------- */

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** The terminal palette comes from tokens.css; cursor and selection follow the accent. */
export function termTheme() {
  const a = prefs().accent;
  const c = (n: string) => css(`--term-${n}`);
  return {
    background: c('bg'),
    foreground: c('fg'),
    cursor: a,
    cursorAccent: c('bg'),
    selectionBackground: `${a}40`,
    selectionInactiveBackground: `${a}26`,
    // xterm 6 draws its own scrollbar: same colours as the app's thin scrollbars (base.css)
    scrollbarSliderBackground: css('--scroll'),
    scrollbarSliderHoverBackground: css('--sheen'),
    scrollbarSliderActiveBackground: css('--sheen-2'),
    black: c('black'),
    red: c('red'),
    green: c('green'),
    yellow: c('yellow'),
    blue: c('blue'),
    magenta: c('magenta'),
    cyan: c('cyan'),
    white: c('white'),
    brightBlack: c('bright-black'),
    brightRed: c('bright-red'),
    brightGreen: c('bright-green'),
    brightYellow: c('bright-yellow'),
    brightBlue: c('bright-blue'),
    brightMagenta: c('bright-magenta'),
    brightCyan: c('bright-cyan'),
    brightWhite: c('bright-white'),
  };
}

/** "System": the OS monospace (Consolas on Windows, Menlo/SF Mono on macOS). */
const SYSTEM_MONO = 'ui-monospace, "Cascadia Mono", Consolas, Menlo, "DejaVu Sans Mono", monospace';
export const termFont = (): string =>
  prefs().font === 'system' ? SYSTEM_MONO : `"${prefs().font}", "JetBrains Mono", ${SYSTEM_MONO}`;

export async function applyFont(): Promise<void> {
  if (prefs().font !== 'system') await document.fonts.load(`14px "${prefs().font}"`).catch(() => {});
  for (const tab of S.tabs) tab.term.options.fontFamily = termFont();
  resize();
}

export function applyTermTheme(): void {
  for (const tab of S.tabs) tab.term.options.theme = termTheme();
}

export function zoom(d: number): void {
  const size = Math.max(10, Math.min(24, prefs().fontSize + d));
  saveConfig((c) => {
    c.preferences.fontSize = size;
  });
  for (const tab of S.tabs) tab.term.options.fontSize = size;
  resize();
}

/* ---------- labels ---------- */

export const projOf = (tab: Tab): string => tab.root || tab.lastCwd || tab.cwd;
const ownLabel = (tab: Tab): string =>
  tab.name || (tab.task ? `⎇ ${tab.task}` : '') || tab.title || base(tab.cwd);

export { ownLabel };

/** "repo: title", to see at a glance which repository each tab belongs to. */
export function label(tab: Tab): string {
  const s = ownLabel(tab);
  const r = repoName(projOf(tab));
  return !r || s === r || s.startsWith(`${r}:`) ? s : `${r}: ${s}`;
}

/** A Claude tab that is working asks before closing. */
export const working = (tab: Tab): boolean => tab.mode !== 'shell' && !tab.dead && tab.busy;

/* ---------- GPU ---------- */

// WebGL draws the terminal on the GPU, much smoother with how much Claude Code redraws. Chromium
// allows about 16 contexts and drops the oldest, so only the last tabs seen get one; without
// WebGL the normal renderer goes on.
const GPU_MAX = 4;
const gpuTabs: Tab[] = [];
function gpu(tab: Tab | null): void {
  if (!tab || tab.closed) return;
  const i = gpuTabs.indexOf(tab);
  if (i >= 0) gpuTabs.splice(i, 1);
  if (!tab.gl) {
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => {
        gl.dispose();
        if (tab.gl === gl) tab.gl = null;
      });
      tab.term.loadAddon(gl);
      tab.gl = gl;
    } catch {
      return;
    }
  }
  gpuTabs.push(tab);
  while (gpuTabs.length > GPU_MAX) {
    const old = gpuTabs.shift();
    if (!old) break;
    try {
      old.gl?.dispose();
    } catch {}
    old.gl = null;
  }
}

/* ---------- launching ---------- */

export interface LaunchExtra {
  name?: string | null;
  root?: string | null;
  task?: string | null;
  sessionId?: string | null;
  /** Script tabs: the command the shell runs on open. */
  run?: string | null;
  /** Restored tabs: their notes. */
  notes?: string;
  /** Restored script tabs: typed, not run (no `dev` starts by itself when Brisa opens). */
  idle?: boolean;
  /** Put the tab next to the tabs of this project. */
  near?: string;
  /** Open without switching to it. */
  background?: boolean;
  /** Plan mode and the first request (tasks). */
  plan?: boolean;
  prompt?: string;
}

export async function launch(cwd: string, mode: LaunchMode, extra: LaunchExtra = {}): Promise<void> {
  const el = Object.assign(document.createElement('div'), { className: 'term' });
  byId('stage').append(el);
  // rightClickSelectsWord: on macOS a right click would select a word and could never paste.
  const term = new Terminal({
    fontFamily: termFont(),
    fontSize: prefs().fontSize,
    rightClickSelectsWord: false,
    theme: termTheme(),
    cursorBlink: true,
    scrollback: 10000,
    macOptionIsMeta: true,
    allowProposedApi: true,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon((_e, url) => void platform.openUrl(url).catch(() => {})));
  term.open(el);
  pathLinks(term);
  const search = new SearchAddon();
  term.loadAddon(search);
  const id = ++S.seq;
  const tab: Tab = {
    id,
    tag: `${S.nonce}.${id}`,
    cwd,
    mode: mode === 'restore' || mode === 'continue' || mode === 'resume' ? 'claude' : mode,
    name: extra.name ?? null,
    root: extra.root ?? null,
    task: extra.task ?? null,
    sessionId: extra.sessionId ?? null,
    run: extra.run ?? null,
    term,
    fit,
    search,
    gl: null,
    el,
    pty: null,
    kind: 'posix',
    title: '',
    status: '',
    osc: '',
    lastCwd: '',
    dead: false,
    closed: false,
    busy: false,
    since: 0,
    lastOut: 0,
    quiet: null,
    turn: false,
    hookSeen: false,
    closeAsk: false,
    renaming: false,
    node: null,
    lbl: null,
    view: null,
    gcm: '',
    notes: initialNote(extra.sessionId, extra.notes ?? ''),
    usage: null,
    usageAt: 0,
    touched: new Set(),
  };
  search.onDidChangeResults((r) => {
    if (tab === S.active) findCount(r.resultIndex, r.resultCount);
  });
  // Task tabs go next to their project's tabs.
  const near = extra.near ? S.tabs.findLastIndex((x) => insideProject(x, extra.near ?? '')) : -1;
  if (near >= 0) S.tabs.splice(near + 1, 0, tab);
  else S.tabs.push(tab);
  if (!extra.background) select(tab);
  else renderTabs();
  saveSession();
  try {
    fit.fit();
  } catch {}
  // BRISA_TAB goes into the shell's environment: hooks know which tab each event comes from,
  // also when you start claude by hand in a shell tab.
  const pty = platform.spawnPty({
    cols: term.cols,
    rows: term.rows,
    cwd,
    shell: prefs().shell,
    env: { BRISA_TAB: tab.tag },
  });
  tab.pty = pty;
  // OSC 7: the shell reports its folder at every prompt (Brisa sets it up), so git and the
  // explorer follow your `cd`, also on Windows.
  term.parser.registerOscHandler(7, (data) => {
    const dir = osc7(data, S.plat);
    if (dir && dir !== tab.osc) {
      tab.osc = dir;
      if (tab === S.active) gitSoon();
    }
    return true;
  });
  // After closing, the process may still send something: ignored (the terminal is gone).
  pty.onData((d) => {
    if (!tab.closed) {
      term.write(d);
      activity(tab);
      settleOutput(tab);
    }
  });
  pty.onExit(() => {
    tab.dead = true;
    tab.busy = false;
    if (!tab.closed) {
      term.write(`\r\n\x1b[90m${t('terminal.sessionEnded')}\x1b[0m\r\n`);
      renderTabs();
    }
  });
  pty.onError((e) => {
    if (!tab.closed) term.write(`\r\n\x1b[31m${e.message}\x1b[0m\r\n`);
  });
  term.onData((d) => void pty.write(d).catch(() => {}));
  // Claude Code puts a spinner first (◐ ✳ ⠋…): the tab's dot already shows the state. It changes
  // with every frame of the spinner: if the clean text is the same, nothing is repainted.
  term.onTitleChange((s) => {
    const v = s.replace(/^[\p{S}\s]+/u, '') || s;
    if (v !== tab.title) {
      tab.title = v;
      paintTab(tab);
    }
  });
  term.onBell(() => {
    if (tab !== S.active) {
      tab.status = 'bell';
      paintTab(tab);
    }
  });
  // A Brisa shortcut stops there: neither xterm nor the browser does anything else (Ctrl+Shift+V
  // would paste twice).
  term.attachCustomKeyEventHandler((e) => {
    if (e.key === 'Enter' && e.shiftKey && e.type !== 'keydown') return false;
    if (keyHandler(e)) {
      e.preventDefault();
      return false;
    }
    return true;
  });
  tab.kind = await pty.kind;
  // Extra arguments: plan mode and the first request (tasks), single-quoted on one line.
  let args = extra.plan ? ' --permission-mode plan' : '';
  // `--`: a request starting with "-" is not taken for one of claude's options.
  if (extra.prompt) args += ` -- ${shellQuote(extra.prompt.replace(/\s+/g, ' '), tab.kind)}`;
  let cmd = mode === 'shell' ? extra.run || '' : mode === 'restore' ? '' : CMDS[mode] + args;
  if (mode === 'restore') {
    // The tab's exact conversation if known; else the folder's latest; and if the folder has
    // none, a new one (Claude Code would fail with --continue).
    const how = await conversation(cwd, extra.sessionId ?? null);
    const resume = how === 'session' ? ` --resume ${extra.sessionId}` : how === 'last' ? ' --continue' : '';
    cmd = `claude${resume}${args}`;
  }
  if (cmd) void pty.write(cmd + (extra.idle ? '' : '\r')).catch(() => {});
}

const insideProject = (x: Tab, dir: string) => {
  const a = (x.lastCwd || x.cwd).replace(/\\/g, '/').replace(/\/+$/, '');
  const b = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  const n = (s: string) => (S.plat === 'win32' ? s.toLowerCase() : s);
  return `${n(a)}/`.startsWith(`${n(b)}/`);
};

/* ---------- Claude Code conversations ---------- */

let convAt = 0;
let convDirs: Promise<{ name: string }[] | null> = Promise.resolve(null);

/** 'session' (that conversation exists), 'last' (the folder has one) or '' (none). */
async function conversation(cwd: string, sessionId: string | null): Promise<'session' | 'last' | ''> {
  // Restoring several tabs asks in a row: the list of projects is reused for a few seconds.
  if (Date.now() - convAt > 10000) {
    convAt = Date.now();
    convDirs = platform.fs.readdir('~/.claude/projects').catch(() => null);
  }
  const dirs = await convDirs;
  if (!dirs) return sessionId ? 'session' : 'last'; // cannot check: try
  const key = projectKey(cwd);
  const d = dirs.find((x) => projectKey(x.name) === key);
  if (!d) return '';
  const files = await platform.fs.readdir(`~/.claude/projects/${d.name}`).catch(() => []);
  if (sessionId && files.some((f) => f.name === `${sessionId}.jsonl`)) return 'session';
  return files.some((f) => f.name.endsWith('.jsonl')) ? 'last' : '';
}

/* ---------- working or done? ---------- */

/** Called with every chunk of output: it only notes the time; one timer watches for silence. */
function activity(tab: Tab): void {
  tab.lastOut = Date.now();
  if (!tab.busy) {
    tab.busy = true;
    tab.since = tab.lastOut;
    trayLater();
  }
  // With hooks, "done" and "needs you" come from Claude Code; the redraw after them keeps them.
  const kept =
    store.config.value.integration.hooks && tab.hookSeen && (tab.status === 'ready' || tab.status === 'ask');
  if (!kept && tab.status !== 'busy' && (tab !== S.active || !S.focused)) {
    tab.status = 'busy';
    paintTab(tab);
  }
  tab.quiet ??= setTimeout(() => quiet(tab), 1500);
}

export function quiet(tab: Tab): void {
  const idle = Date.now() - tab.lastOut;
  const hooks = store.config.value.integration.hooks;
  // During a turn Claude's spinner paints non-stop: only a long silence (after Esc) ends it.
  const wait = tab.turn && hooks ? 8000 : 1500;
  if (idle < wait) {
    tab.quiet = setTimeout(() => quiet(tab), wait - idle);
    return;
  }
  tab.turn = false;
  tab.quiet = null;
  if (tab.closed) return;
  const before = tab.status;
  const long = Date.now() - tab.since > 4000;
  const away = tab !== S.active || !S.focused;
  tab.busy = false;
  if (hooks && tab.hookSeen) {
    if (tab.status === 'busy') tab.status = '';
  } else {
    const asking = tab.mode !== 'shell' && needsInput(tab);
    if (tab.status === 'busy') tab.status = asking ? 'ask' : long ? 'ready' : '';
    if (away && tab.mode !== 'shell' && (asking || long))
      notify(tab, asking ? t('common.claudeNeedsAnswer') : t('common.claudeDone'));
  }
  if (tab.status !== before) renderTabs();
  else paintTab(tab);
}

/** Without the integration: is the screen showing a question? */
function needsInput(tab: Tab): boolean {
  const b = tab.term.buffer.active;
  let txt = '';
  for (let i = Math.max(0, b.length - 18); i < b.length; i++)
    txt += `${b.getLine(i)?.translateToString(true) ?? ''}\n`;
  return ASKS.test(txt);
}

/** Starts a turn (UserPromptSubmit): working until Stop, a question or a long silence. */
export function startTurn(tab: Tab): void {
  tab.turn = true;
  if (!tab.busy) {
    tab.busy = true;
    tab.since = Date.now();
    trayLater();
  }
  tab.lastOut = Date.now();
  tab.quiet ??= setTimeout(() => quiet(tab), 1500);
  if (tab !== S.active || !S.focused) tab.status = 'busy';
}

/* ---------- panels per tab ---------- */

function saveView(tab: Tab): void {
  const pre = document.getElementById('gdp');
  if (V.diff && pre) V.diff.top = pre.scrollTop;
  tab.view = {
    files: FX.open,
    git: G.open,
    root: FX.root,
    dirs: new Set(FX.dirs),
    sel: FX.sel,
    fq: byId<HTMLInputElement>('fq').value,
    ftop: byId('ftree').scrollTop,
    // Viewer tabs keep what was painted and their scroll: the list and the active one are enough.
    diff: V.vt.length ? { tabs: V.vt, d: V.diff } : null,
  };
}

function restoreView(tab: Tab | null): void {
  const v = tab?.view;
  // A new tab takes the panels' last chosen state.
  FX.open = v ? v.files : store.config.value.ui.filesOpen;
  G.open = v ? v.git : store.config.value.ui.gitOpen;
  FX.sig = '';
  if (!v) {
    FX.keep = null;
    return;
  }
  byId<HTMLInputElement>('fq').value = v.fq;
  // A tab in another folder applies it when the explorer loads that folder (loadFiles).
  FX.keep = { root: v.root, dirs: new Set(v.dirs), sel: v.sel, top: v.ftop };
  if (v.root === FX.root) {
    FX.dirs = FX.keep.dirs;
    FX.sel = v.sel;
  }
  const s = v.diff as { tabs: typeof V.vt; d: (typeof V.vt)[number] } | null;
  if (!s) return;
  V.vt = [...s.tabs];
  // Not reloaded yet: diffs are asked of G.st's repo, still the previous tab's (select reloads).
  const d = V.vt.includes(s.d) ? s.d : V.vt[0];
  if (d) activateView(d, false);
}

/* ---------- select, close ---------- */

export function select(tab: Tab | null): void {
  const gcm = byId<HTMLTextAreaElement>('gcm');
  // A half-written commit message belongs to its tab (and repo): it must not end up in another's.
  if (S.active && S.active !== tab) {
    S.active.gcm = gcm.value;
    saveView(S.active);
  }
  const changed = S.active !== tab;
  if (changed) {
    abortGenerate();
    gcm.value = tab?.gcm ?? '';
    fitGcm();
  }
  S.active = tab;
  if (tab) tab.status = '';
  for (const x of S.tabs) x.el.classList.toggle('on', x === tab);
  byId('welcome').hidden = !!tab;
  byId('dock').hidden = !tab;
  renderTabs();
  renderChips();
  renderUsage();
  renderNotes();
  // Git's state stays until the new tab's arrives (no flicker); what was open closes, and a
  // pending confirmation ("Discard all?") cannot end up applied to another repo.
  G.commit = null;
  G.amend = false;
  G.confirm = null;
  closeFindIfOpen();
  saveSession();
  closeDiff();
  if (changed) {
    restoreView(tab);
    syncWatch();
  }
  if (S.restoring) return; // restoring refreshes once, at the end
  gpu(tab);
  renderGit();
  // The viewer's file may have changed meanwhile: reload it when this tab's git state arrives
  // (diffs are asked of G.st's repo).
  const d = changed ? V.diff : null;
  void gitRefresh().then(() => {
    if (d?.reopen && V.diff === d) void reloadViewer();
  });
  if (tab)
    requestAnimationFrame(() => {
      resize();
      tab.term.focus();
    });
}

export function close(tab: Tab | null = S.active, force = false): void {
  if (!tab) return;
  if (!force && working(tab) && !tab.closeAsk) {
    tab.closeAsk = true;
    paintTab(tab);
    setTimeout(() => {
      tab.closeAsk = false;
      if (!tab.closed) paintTab(tab);
    }, 3000);
    return;
  }
  tab.closed = true;
  if (tab.quiet) clearTimeout(tab.quiet);
  const g = gpuTabs.indexOf(tab);
  if (g >= 0) gpuTabs.splice(g, 1);
  void tab.pty?.kill().catch(() => {});
  tab.term.dispose();
  tab.el.remove();
  tab.node?.remove();
  const i = S.tabs.indexOf(tab);
  S.tabs.splice(i, 1);
  if (tab === S.active) select(S.tabs[Math.min(i, S.tabs.length - 1)] ?? null);
  else renderTabs();
  saveSession();
}

let lastWindow = '';

export function resize(): void {
  const a = S.active;
  if (!a) return;
  const before = `${a.term.cols}x${a.term.rows}`;
  try {
    a.fit.fit();
  } catch {}
  if (a.dead) return;
  // Only when a panel changed the terminal's size: while the window itself is being resized the
  // terminal must stay visible.
  const win = `${innerWidth}x${innerHeight}`;
  const panel = win === lastWindow;
  lastWindow = win;
  if (panel && `${a.term.cols}x${a.term.rows}` !== before && a.mode !== 'shell') settle(a);
  void a.pty?.resize(a.term.cols, a.term.rows).catch(() => {});
}

/* ---------- hiding the reflow ---------- */

// When a Claude tab changes size (the viewer or a panel opens or closes), xterm first reflows the
// old screen to the new width and then Claude Code repaints its whole UI: two different frames in
// a row. The terminal is hidden for that moment and shows again once Claude's output goes quiet
// (or after SETTLE_MAX at most), so only the final frame is seen.
const SETTLE_QUIET = 80;
const SETTLE_MAX = 300;
const settling = new WeakMap<
  Tab,
  { quiet?: ReturnType<typeof setTimeout>; max: ReturnType<typeof setTimeout> }
>();

function settle(tab: Tab): void {
  const s = settling.get(tab);
  if (s) {
    clearTimeout(s.quiet);
    clearTimeout(s.max);
  }
  tab.el.classList.add('settling');
  settling.set(tab, { max: setTimeout(() => settled(tab), SETTLE_MAX) });
}

/** Output while settling: shown once it has been quiet for a moment. */
function settleOutput(tab: Tab): void {
  const s = settling.get(tab);
  if (!s) return;
  clearTimeout(s.quiet);
  s.quiet = setTimeout(() => settled(tab), SETTLE_QUIET);
}

function settled(tab: Tab): void {
  const s = settling.get(tab);
  if (!s) return;
  clearTimeout(s.quiet);
  clearTimeout(s.max);
  settling.delete(tab);
  tab.el.classList.remove('settling');
}

export const nextTab = (step: number): void => {
  if (!S.tabs.length) return;
  const i = S.active ? S.tabs.indexOf(S.active) : 0;
  select(S.tabs[(i + step + S.tabs.length) % S.tabs.length] ?? null);
};

/* ---------- typing ---------- */

/** Raw input to the active terminal (keys, control sequences). */
export function raw(data: string): void {
  const a = S.active;
  if (!a || a.dead) return;
  void a.pty?.write(data).catch(() => {});
  a.term.focus();
}

/** A line sent as if typed and Enter pressed; multi-line text goes as a paste. */
export function send(text: string): void {
  const a = S.active;
  const p = a?.pty;
  if (!a || a.dead || !p || !text.trim()) return;
  const body = text.includes('\n') ? `\x1b[200~${text}\x1b[201~` : text;
  p.write(body)
    .then(() => setTimeout(() => void p.write('\r').catch(() => {}), 60))
    .catch(() => {});
  a.term.focus();
}

export function copySel(clear = false): void {
  const s = S.active?.term.getSelection();
  if (!s) return;
  void navigator.clipboard.writeText(s).catch(() => {});
  if (clear) S.active?.term.clearSelection();
}

export async function pasteClip(attach: (files: File[]) => void): Promise<void> {
  const a = S.active;
  if (!a || a.dead) return;
  // An image on the clipboard is attached (as when pasting it); text is pasted into the terminal.
  try {
    for (const it of await navigator.clipboard.read()) {
      const type = it.types.find((x) => x.startsWith('image/'));
      if (type) return attach([new File([await it.getType(type)], `pegado.${type.split('/')[1]}`, { type })]);
    }
  } catch {}
  const text = await navigator.clipboard.readText().catch(() => '');
  if (text) {
    a.term.paste(text);
    a.term.focus();
  }
}

/* ---------- saved tabs ---------- */

let lastSaved = '';

export function saveSession(): void {
  // While restoring, the tab list is incomplete: saving it would lose those still to open.
  if (S.restoring) return;
  const v = {
    tabs: S.tabs.map((tab) => ({
      cwd: tab.lastCwd || tab.cwd,
      mode: tab.mode,
      name: tab.name,
      root: tab.root,
      task: tab.task,
      sessionId: tab.mode === 'shell' ? null : tab.sessionId,
      run: tab.mode === 'shell' ? tab.run : null,
      notes: tab.notes,
    })),
    active: S.active ? S.tabs.indexOf(S.active) : -1,
  };
  // Called often (every git refresh): written only when it changes.
  const json = JSON.stringify(v);
  if (json === lastSaved) return;
  lastSaved = json;
  store.sessions
    .update((s) => {
      s.tabs = v.tabs;
      s.active = v.active;
    })
    .catch(() => {
      lastSaved = '';
    });
}

/** Each tab's conversation (from the statusLine and hooks): on restore, each resumes its own. */
export function rememberSession(tab: Tab, id: unknown): void {
  if (typeof id === 'string' && id && id !== tab.sessionId) {
    tab.sessionId = id;
    saveSession();
    notesForSession(tab);
  }
}

/** Reopens the saved tabs, all at once; then `dir` (from `brisa <folder>`), or the launcher. */
export async function restoreSession(
  dir: string | null,
  open: (dir: string) => void,
  launcher: () => void,
): Promise<void> {
  const s = store.sessions.value;
  const list = s.tabs;
  const ok = await Promise.all(
    list.map((x) =>
      platform.fs
        .stat(x.cwd)
        .then((st) => st.isDirectory)
        .catch(() => false),
    ),
  );
  S.restoring = true;
  let activeTab: Tab | null = null;
  try {
    // launch() adds the tab before its first await, so the order is kept; if one fails, the
    // others still open.
    const opening: Promise<void>[] = [];
    for (const [i, x] of list.entries()) {
      if (!ok[i]) continue;
      opening.push(
        launch(x.cwd, x.mode === 'shell' ? 'shell' : 'restore', {
          name: x.name,
          root: x.root,
          task: x.task,
          sessionId: x.sessionId,
          notes: x.notes ?? '',
          ...(x.run ? { run: x.run, idle: true } : {}),
        }).catch((e) => platform.log('error', String(e))),
      );
      if (i === s.active) activeTab = S.tabs.at(-1) ?? null;
    }
    await Promise.all(opening);
  } finally {
    S.restoring = false;
  }
  saveSession();
  if (S.tabs.length) select(activeTab ?? S.tabs[0] ?? null);
  if (dir) return open(dir);
  // Nothing to restore: the launcher (the usual thing is opening Claude in a project).
  if (!S.tabs.length) launcher();
}

/* ---------- start ---------- */

export function initTerminal(): void {
  new ResizeObserver(resize).observe(byId('stage'));
  // Minutes of work tick by themselves.
  setInterval(() => {
    for (const tab of S.tabs) if (working(tab)) paintTab(tab);
  }, 30000);
}
