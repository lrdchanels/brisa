// The contract between the UI and the system. Two implementations: native.ts (Tauri) and
// browser.ts (plain browser for `npm run dev`, unit and E2E tests). When you add a capability,
// add it here first, then to both implementations; the type checker keeps them in step.

/** Names of the JSON documents the app may store. Must match ALLOWED in src-tauri/src/storage.rs
 *  (a unit test checks it). Add a key in both places to persist a new document. */
export const STORE_KEYS = ['config', 'sessions', 'notes'] as const;
export type StoreKey = (typeof STORE_KEYS)[number];

export interface FileFilter {
  /** Shown in the dialog, e.g. 'Configuración de Brisa'. */
  name: string;
  /** Without the dot: ['json']. */
  extensions: string[];
}

export interface FileDrop {
  type: 'enter' | 'over' | 'drop' | 'leave';
  paths: string[];
  x: number;
  y: number;
}

export interface PickedFile {
  name: string;
  bytes: Uint8Array;
}

export interface Update {
  version: string;
  notes?: string;
  /** Downloads, installs and relaunches. `onProgress` gets 0–1, or null when the size is unknown. */
  install(onProgress?: (fraction: number | null) => void): Promise<void>;
}

/** A native menu: top-level submenus of items. On macOS the first submenu is the app menu. */
export type MenuEntry =
  | { id: string; text: string; accelerator?: string; action: () => void }
  | { separator: true }
  | {
      predefined:
        | 'Copy'
        | 'Cut'
        | 'Paste'
        | 'SelectAll'
        | 'Undo'
        | 'Redo'
        | 'Quit'
        | 'Minimize'
        | 'Fullscreen'
        | 'Hide'
        | 'HideOthers'
        | 'About';
    };
export interface MenuSpec {
  text: string;
  items: MenuEntry[];
}

/** A context menu (right click): items, separators, checkable items and submenus. */
export type PopupItem =
  | { separator: true }
  | { text: string; checked?: boolean; action: () => void }
  | { text: string; items: PopupItem[] };

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Node's names, which is what the UI compares against. */
export type OsName = 'win32' | 'darwin' | 'linux';

export interface OsInfo {
  platform: OsName;
  home: string;
  tmp: string;
  /** The executable's stable path (written into Claude Code's hooks). */
  exe: string;
  version: string;
}

export interface DirEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export interface FileStat {
  size: number;
  mtimeMs: number;
  isFile: boolean;
  isDirectory: boolean;
}

/** Files on any path (explorer, viewer, attachments, ~/.claude): see docs/decisions.md.
 *  Errors carry a kind: `not_found`, `permission`, `exists`, `not_allowed`… (lib/errors.ts). */
export interface Fs {
  readText(path: string): Promise<string>;
  readBase64(path: string): Promise<string>;
  /** Text as is; bytes are written byte for byte. Atomic (temp file + rename). */
  write(path: string, data: string | Uint8Array): Promise<void>;
  readdir(path: string): Promise<DirEntry[]>;
  stat(path: string): Promise<FileStat>;
  /** For several paths in one call: true where the path is a file (clickable paths). */
  areFiles(paths: string[]): Promise<boolean[]>;
  exists(path: string): Promise<boolean>;
  mkdir(path: string, recursive?: boolean): Promise<void>;
  /** Never removes the home folder or a drive root. */
  rm(path: string): Promise<void>;
  /** Byte-for-byte copy; creates the destination folder. */
  copy(from: string, to: string): Promise<void>;
  trash(path: string): Promise<void>;
}

/** What kind of shell a terminal runs, which decides how commands are typed into it. */
export type ShellKind = 'pwsh' | 'cmd' | 'posix';

export interface PtyOptions {
  cols: number;
  rows: number;
  cwd: string;
  /** Shell id from shells(); empty for the default. */
  shell: string;
  env: Record<string, string>;
}

export interface Pty {
  onData(f: (bytes: Uint8Array) => void): void;
  onExit(f: (code: number) => void): void;
  onError(f: (e: Error) => void): void;
  write(data: string): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  kill(): Promise<void>;
  readonly pid: Promise<number>;
  readonly kind: Promise<ShellKind>;
}

export interface ShellInfo {
  id: string;
  label: string;
}

export interface RunResult {
  code: number;
  out: string;
  err: string;
}

/** Which model `claude -p` uses: quick (Haiku, short texts) or the user's default. */
export type ModelTier = 'quick';

export interface SampleOptions {
  modelTier?: ModelTier;
  signal?: AbortSignal;
  /** The text so far, each time a chunk arrives. */
  onText?: (text: string) => void;
  /** Milliseconds; past it the run is cancelled and fails with a TimeoutError. */
  timeout?: number;
}

export interface TrayItem {
  /** Separators have no label. */
  label?: string;
  action?: () => void;
}

/** Events Rust sends: hook lines, statusLine snapshots, watched files and folders to open. */
export interface PlatformEvents {
  hook: [string, string][];
  status: { tag: string; json: string; mtime: number };
  viewer: null;
  project: null;
  open: string;
}

export interface Platform {
  /** True inside the Tauri app, false in a plain browser. */
  readonly isApp: boolean;

  /* storage: JSON documents in the app data folder, written atomically */
  read<T = unknown>(key: StoreKey): Promise<T | null>;
  write(key: StoreKey, value: unknown): Promise<void>;
  clearAll(): Promise<void>;
  openDataFolder(): Promise<void>;
  openLogFolder(): Promise<void>;

  /* files chosen by the user; dialogs open in Rust, so the webview never handles paths */
  pickFiles(opts: { title?: string; filters: FileFilter[]; multiple?: boolean }): Promise<PickedFile[]>;
  /** Dialog to choose files to attach → their absolute paths ([] if cancelled or in the browser). */
  pickPaths(title?: string): Promise<string[]>;
  /** Files dragged over the window from outside, with their paths (app only; position in CSS px). */
  onFileDrop(cb: (e: FileDrop) => void): void;
  openText(filter: FileFilter): Promise<string | null>;
  /** Asks where to save and writes the text. Returns the path, or null if cancelled. */
  saveAs(opts: { fileName: string; contents: string; filter: FileFilter }): Promise<string | null>;

  /* Brisa: the developer tools (files, terminals, processes, Claude) */
  osInfo(): Promise<OsInfo>;
  /** The folder passed when Brisa opened (`brisa <folder>`), once. */
  startupDir(): Promise<string | null>;
  fs: Fs;
  spawnPty(opts: PtyOptions): Pty;
  shells(): Promise<ShellInfo[]>;
  /** On (re)load the previous page's terminals have no owner any more. */
  killAllPtys(): Promise<void>;
  /** Short processes (git…), with a timeout in ms. Never rejects: failures have code -1. */
  run(cmd: string, args: string[], cwd: string, timeout?: number): Promise<RunResult>;
  /** `claude -p` with the user's subscription. Rejects with AbortError or TimeoutError when cut. */
  sample(prompt: string, opts?: SampleOptions): Promise<string>;
  /** Opens a file with its program (or reveals it, if it could execute something). */
  openPath(path: string): Promise<void>;
  /** Watches the viewer's file and the project folder (events `viewer` and `project`). */
  watch(viewer: string, project: string): Promise<void>;
  /** Empties the hook event log (after turning the integration on). */
  hooksReset(): Promise<void>;
  on<K extends keyof PlatformEvents>(name: K, f: (payload: PlatformEvents[K]) => void): void;
  setTray(opts: { icon: string; title: string; tooltip: string; items: TrayItem[] }): Promise<void>;
  removeTray(): Promise<void>;
  /** macOS and Linux: badge on the icon; Windows: in the window title (what the taskbar shows). */
  setBadge(text: string): Promise<void>;
  windowShow(): Promise<void>;
  windowMinimize(): Promise<void>;
  windowToggleMaximize(): Promise<void>;
  windowClose(): Promise<void>;
  popupMenu(items: PopupItem[]): Promise<void>;
  /** Asks for permission to notify (call it after a click, never on start). */
  requestNotifications(): Promise<void>;

  /* system */
  /** http(s) links only. */
  openUrl(url: string): Promise<void>;
  /** Shows a notification if allowed (never asks). */
  notify(title: string, body: string): Promise<boolean>;
  log(level: LogLevel, message: string): void;

  /* app */
  version(): Promise<string>;
  checkUpdate(): Promise<Update | null>;
  setMenu(menu: MenuSpec[]): Promise<void>;
  reload(): void;
}
