// Runtime state shared by the views: the open tabs, the active one and facts about the machine.
// Nothing here is persisted directly (see store/ for that). Views mutate it and repaint.

import { toAppError } from './lib/errors';
import type { OsName, Pty, ShellKind } from './platform';
import { type Config, store } from './store';
import type { FitAddon, SearchAddon, Terminal, WebglAddon } from './ui/libs';
import { toast } from './ui/toast';

/** The dot on a tab: Claude working, finished, asking, or a terminal bell. */
export type TabStatus = '' | 'busy' | 'ready' | 'ask' | 'bell';

/** What each tab had open in the side panels, restored when it becomes active again. */
export interface TabView {
  files: boolean;
  git: boolean;
  root: string;
  dirs: Set<string>;
  sel: string;
  fq: string;
  ftop: number;
  diff: { tabs: unknown[]; d: unknown } | null;
}

export interface Tab {
  id: number;
  /** BRISA_TAB: which tab each hook event and statusLine belongs to. */
  tag: string;
  cwd: string;
  mode: 'claude' | 'shell';
  name: string | null;
  root: string | null;
  task: string | null;
  sessionId: string | null;
  run: string | null;
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  gl: WebglAddon | null;
  el: HTMLElement;
  pty: Pty | null;
  kind: ShellKind;
  title: string;
  status: TabStatus;
  /** Folder reported by the shell (OSC 7) and the last one known. */
  osc: string;
  lastCwd: string;
  dead: boolean;
  closed: boolean;
  busy: boolean;
  since: number;
  lastOut: number;
  quiet: ReturnType<typeof setTimeout> | null;
  /** Between UserPromptSubmit and Stop (with the integration). */
  turn: boolean;
  hookSeen: boolean;
  closeAsk: boolean;
  renaming: boolean;
  node: HTMLElement | null;
  lbl: HTMLElement | null;
  view: TabView | null;
  /** Half-written commit message: it belongs to its tab (and repo). */
  gcm: string;
  /** The notes panel's text for this tab. */
  notes: string;
  /** Last statusLine JSON from Claude Code, and when it arrived. */
  // biome-ignore lint/suspicious/noExplicitAny: Claude Code's statusLine payload, read defensively.
  usage: any;
  usageAt: number;
  /** Files Claude edited in this tab's session (normalised absolute paths). */
  touched: Set<string>;
}

export const S = {
  tabs: [] as Tab[],
  active: null as Tab | null,
  /** The window has focus (read for every chunk of output, so not document.hasFocus()). */
  focused: typeof document !== 'undefined' && document.hasFocus(),
  plat: 'linux' as OsName,
  exe: '',
  home: '',
  tmp: '',
  isMac: false,
  /** While restoring tabs on start, saving would lose those not yet open. */
  restoring: false,
  seq: 0,
  /** Unique per run: tags from a previous run never match a tab of this one. */
  nonce: Date.now().toString(36),
  /** The tab of the last notification: clicking it brings Brisa to that tab. */
  lastNotified: null as { tab: Tab; at: number } | null,
};

export const prefs = (): Config['preferences'] => store.config.value.preferences;
export const integ = (): Config['integration'] => store.config.value.integration;
export const ui = (): Config['ui'] => store.config.value.ui;

/** Saves a change to the config; a failed save is shown, never thrown at the caller. */
export function saveConfig(f: (c: Config) => void): void {
  store.config.update(f).catch((e) => toast(toAppError(e).message, 'error'));
}

/** For periodic async work: if the previous run has not finished, this one is skipped. */
export function single(fn: () => Promise<void>): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await fn();
    } finally {
      running = false;
    }
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** `$('#id')` for the static shell: the node always exists once the shell is painted. */
export const byId = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const n = document.getElementById(id);
  if (!n) throw new Error(`Missing element: #${id}`);
  return n as T;
};
