// Brisa's persisted state: `config` (preferences, the Claude Code integration and what the UI
// remembers: recent folders, tab colours, panel widths…) and `sessions` (the open tabs, restored
// on start), plus backup and restore (Settings → Export / Import).
//
// To add a document: add its key to STORE_KEYS (src/platform/types.ts) and ALLOWED
// (src-tauri/src/storage.rs), create a Doc below and add it to DOCS.

import { APP } from '../app.config';
import { LOCALES, type LocalePreference } from '../i18n';
import type { StoredNote } from '../lib/notes';
import { platform } from '../platform';
import { Doc, InvalidDocumentError } from './doc';

export { InvalidDocumentError, NewerVersionError } from './doc';

const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isStr = (v: unknown): v is string => typeof v === 'string';
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const HEX = /^#[0-9a-f]{6}$/i;

/* ---------- config ---------- */

/** Claude Code's rate limits as its statusLine reports them. */
export interface RateWindow {
  used_percentage: number;
  resets_at: number | string;
}
export interface RateLimits {
  five_hour?: RateWindow;
  seven_day?: RateWindow;
}

export interface Config {
  preferences: {
    locale: LocalePreference;
    /** Check for a new version when the app opens. */
    updates: boolean;
    /** Interface and terminal accent, #rrggbb. */
    accent: string;
    /** Terminal font family, or 'system'. */
    font: string;
    fontSize: number;
    /** System notifications when Claude finishes or needs you. */
    notify: boolean;
    sound: boolean;
    tray: boolean;
    /** Shell id for new tabs; empty for the default. */
    shell: string;
    /** Claude Code's /voice tap mode has been turned on once. */
    voice: boolean;
  };
  /** Hooks and statusLine in ~/.claude/settings.json: they depend on this machine. */
  integration: {
    hooks: boolean;
    usage: boolean;
    /** The first-run offer was answered. */
    offered: boolean;
    /** The user's own statusLine before Brisa's, restored when turning the integration off. */
    prevStatus: Record<string, unknown> | null;
  };
  ui: {
    recents: string[];
    /** Tab colour per project root. */
    colors: Record<string, string>;
    /** How often each Claude command or skill was run (the top five get a chip). */
    cmdUse: Record<string, number>;
    /** Folded sections of the git panel. */
    gitFold: Record<string, boolean>;
    filesOpen: boolean;
    gitOpen: boolean;
    notesOpen: boolean;
    /** Markdown shown formatted in the viewer. */
    mdView: boolean;
    /** Panel widths in px (0: the default). */
    widths: Record<string, number>;
    /** Last files opened, per project root. */
    recentFiles: Record<string, string[]>;
    /** Account limits seen last, shown before Claude Code reports again. */
    lastLimits: { at: number; lim: RateLimits | null };
  };
}

export const DEFAULT_ACCENT = '#7c8cff';

export const config = new Doc<Config>({
  key: 'config',
  version: 1,
  defaults: () => ({
    preferences: {
      locale: 'system',
      updates: true,
      accent: DEFAULT_ACCENT,
      font: 'Geist Mono',
      fontSize: 14,
      notify: true,
      sound: false,
      tray: false,
      shell: '',
      voice: false,
    },
    integration: { hooks: false, usage: false, offered: false, prevStatus: null },
    ui: {
      recents: ['~'],
      colors: {},
      cmdUse: {},
      gitFold: {},
      filesOpen: false,
      gitOpen: false,
      notesOpen: false,
      mdView: true,
      widths: {},
      recentFiles: {},
      lastLimits: { at: 0, lim: null },
    },
  }),
  // Restored backups and hand-edited files must hold values the settings UI could produce.
  validate: ({ preferences: p, integration: i, ui }) =>
    (p.locale === 'system' || LOCALES.includes(p.locale)) &&
    isBool(p.updates) &&
    HEX.test(p.accent) &&
    isStr(p.font) &&
    Number.isInteger(p.fontSize) &&
    p.fontSize >= 10 &&
    p.fontSize <= 24 &&
    isBool(p.notify) &&
    isBool(p.sound) &&
    isBool(p.tray) &&
    isStr(p.shell) &&
    isBool(p.voice) &&
    isBool(i.hooks) &&
    isBool(i.usage) &&
    isBool(i.offered) &&
    (i.prevStatus === null || isObj(i.prevStatus)) &&
    Array.isArray(ui.recents) &&
    ui.recents.every(isStr) &&
    isObj(ui.colors) &&
    Object.values(ui.colors).every((c) => isStr(c) && HEX.test(c)) &&
    isObj(ui.cmdUse) &&
    isObj(ui.gitFold) &&
    isBool(ui.filesOpen) &&
    isBool(ui.gitOpen) &&
    isBool(ui.notesOpen) &&
    isBool(ui.mdView) &&
    isObj(ui.widths) &&
    isObj(ui.recentFiles),
});

/* ---------- sessions ---------- */

export interface SavedTab {
  cwd: string;
  mode: 'claude' | 'shell';
  name: string | null;
  root: string | null;
  /** Branch of the parallel task (worktree) the tab works in. */
  task: string | null;
  /** Claude Code conversation to resume (--resume). */
  sessionId: string | null;
  /** Script tabs: the command, typed but not run on restore. */
  run: string | null;
  /** The notes panel's text (absent in tabs saved before notes existed). */
  notes?: string;
}

export interface Sessions {
  tabs: SavedTab[];
  active: number;
}

export const sessions = new Doc<Sessions>({
  key: 'sessions',
  version: 1,
  defaults: () => ({ tabs: [], active: -1 }),
  validate: (s) =>
    Array.isArray(s.tabs) &&
    s.tabs.every((t) => isObj(t) && isStr(t.cwd) && (t.mode === 'claude' || t.mode === 'shell')) &&
    Number.isInteger(s.active),
});

/* ---------- notes ---------- */

export interface NotesDoc {
  /** The notes panel's text per Claude Code conversation: it outlives the tab. */
  bySession: Record<string, StoredNote>;
}

export const notes = new Doc<NotesDoc>({
  key: 'notes',
  version: 1,
  defaults: () => ({ bySession: {} }),
  validate: (n) =>
    isObj(n.bySession) &&
    Object.values(n.bySession).every((x) => isObj(x) && isStr(x.text) && Number.isFinite(x.at)),
});

/* ---------- Brisa 1.0.0 (localStorage) ---------- */

/** Brisa 1.0.0 kept everything in the webview's localStorage under `brisa.<name>`. */
export function legacyConfig(
  get: (k: string) => unknown,
): { config: Partial<Config>; sessions: Sessions | null } | null {
  const cfg = get('cfg');
  if (!isObj(cfg)) return null;
  const d = config.opts.defaults();
  const pick = <T>(v: unknown, ok: (x: unknown) => boolean, fallback: T): T => (ok(v) ? (v as T) : fallback);
  const p = d.preferences;
  const font = get('font');
  const out: Partial<Config> = {
    preferences: {
      ...p,
      locale: cfg.lang === 'es' || cfg.lang === 'en' ? cfg.lang : 'system',
      accent: pick(cfg.accent, (v) => isStr(v) && HEX.test(v), p.accent),
      font: pick(cfg.font === 'Menlo' ? 'system' : cfg.font, isStr, p.font),
      fontSize: pick(
        font,
        (v) => Number.isInteger(v) && (v as number) >= 10 && (v as number) <= 24,
        p.fontSize,
      ),
      notify: pick(cfg.notify, isBool, p.notify),
      sound: pick(cfg.sound, isBool, p.sound),
      tray: pick(cfg.tray, isBool, p.tray),
      shell: pick(cfg.shell, isStr, p.shell),
      voice: pick(cfg.voice, isBool, p.voice),
    },
    integration: {
      hooks: pick(cfg.hooks, isBool, false),
      usage: pick(cfg.usage, isBool, false),
      offered: pick(cfg.offered, isBool, false),
      prevStatus: pick(cfg.prevStatus, isObj, null),
    },
    ui: {
      ...d.ui,
      recents: pick(get('recents'), (v) => Array.isArray(v) && v.every(isStr), d.ui.recents),
      colors: pick(get('colors'), isObj, {}),
      cmdUse: pick(get('cmdUse'), isObj, {}),
      gitFold: pick(get('gitFold'), isObj, {}),
      filesOpen: pick(get('filesOpen'), isBool, false),
      gitOpen: pick(get('gitOpen'), isBool, false),
      mdView: pick(get('mdView'), isBool, true),
      widths: Object.fromEntries(
        ['files', 'gdiff', 'git'].map((id) => [id, pick(get(`w-${id}`), Number.isFinite, 0)]),
      ),
      recentFiles: pick(get('recentFiles'), isObj, {}),
    },
  };
  const s = get('session');
  const sess =
    isObj(s) && Array.isArray(s.tabs)
      ? { tabs: s.tabs as SavedTab[], active: Number.isInteger(s.active) ? (s.active as number) : 0 }
      : null;
  return { config: out, sessions: sess };
}

const LEGACY_PREFIX = 'brisa.';

/** Imports Brisa 1.0.0's localStorage once, when there is no config document yet. */
async function importLegacy(): Promise<void> {
  if (typeof localStorage === 'undefined' || !platform.isApp) return;
  const get = (k: string): unknown => {
    try {
      return JSON.parse(localStorage.getItem(LEGACY_PREFIX + k) ?? 'null');
    } catch {
      return null;
    }
  };
  const legacy = legacyConfig(get);
  if (!legacy) return;
  try {
    config.value = config.hydrate({ version: 1, value: legacy.config });
    if (legacy.sessions) sessions.value = sessions.hydrate({ version: 1, value: legacy.sessions });
  } catch (e) {
    if (!(e instanceof InvalidDocumentError)) throw e;
    return;
  }
  await config.save();
  await sessions.save();
  for (const k of Object.keys(localStorage)) if (k.startsWith(LEGACY_PREFIX)) localStorage.removeItem(k);
}

/* ---------- all documents ---------- */

const DOCS = [config, sessions, notes] as const;

export const store = {
  config,
  sessions,
  notes,

  async load(): Promise<void> {
    const fresh = (await platform.read('config')) === null;
    await Promise.all(DOCS.map((d) => d.load()));
    if (fresh) await importLegacy();
  },

  reset(): void {
    for (const d of DOCS) d.reset();
  },

  /** Backup file contents: the configuration (not the open tabs, which belong to this machine). */
  backup(): string {
    return JSON.stringify(
      {
        app: APP.id,
        format: 1,
        exported: new Date().toISOString(),
        docs: { config: config.envelope() },
      },
      null,
      1,
    );
  },

  /**
   * Validates and applies a backup and saves it. The integration settings stay as they are on
   * this machine. Throws InvalidBackupError or NewerVersionError without touching the state.
   */
  async restore(text: string): Promise<void> {
    let parsed: { app?: unknown; docs?: Record<string, unknown> };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new InvalidBackupError();
    }
    if (parsed?.app !== APP.id || typeof parsed.docs !== 'object' || parsed.docs === null)
      throw new InvalidBackupError();
    let value: Config;
    try {
      value = config.hydrate(parsed.docs.config ?? null);
    } catch (e) {
      throw e instanceof InvalidDocumentError ? new InvalidBackupError() : e;
    }
    value.integration = config.value.integration;
    config.value = value;
    await config.save();
  },
};

export class InvalidBackupError extends Error {}
