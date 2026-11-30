// Tauri implementation of the platform. The only module that imports @tauri-apps/*.
// Plugins are imported lazily so the browser build never loads them.

import { APP } from '../app.config';
import { unpackFiles } from '../lib/pack';
import type { DirEntry, FileStat, Platform, PopupItem, Pty, RunResult, ShellInfo, ShellKind } from './types';

const core = () => import('@tauri-apps/api/core');
const invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> =>
  (await core()).invoke<T>(cmd, args);
const win = async () => (await import('@tauri-apps/api/window')).getCurrentWindow();

const named = (name: 'AbortError' | 'TimeoutError') => Object.assign(new Error(name), { name });

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

let info: ReturnType<Platform['osInfo']> | null = null;

/** Terminal output arrives as bytes through a Channel (faster than events); xterm decodes UTF-8. */
function spawnPty(opts: Parameters<Platform['spawnPty']>[0]): Pty {
  const handlers = {
    data: [] as ((b: Uint8Array) => void)[],
    exit: [] as ((c: number) => void)[],
    error: [] as ((e: Error) => void)[],
  };
  const ready = (async () => {
    const { Channel } = await core();
    const out = new Channel<ArrayBuffer | number[]>();
    const exit = new Channel<number>();
    out.onmessage = (d) => {
      const b = d instanceof ArrayBuffer ? new Uint8Array(d) : Uint8Array.from(d);
      for (const f of handlers.data) f(b);
    };
    exit.onmessage = (code) => {
      for (const f of handlers.exit) f(code);
    };
    return invoke<{ id: number; pid: number; kind: ShellKind }>('pty_spawn', {
      opts,
      onData: out,
      onExit: exit,
    });
  })();
  ready.catch((e: unknown) => {
    const err = e instanceof Error ? e : new Error(String((e as { message?: unknown })?.message ?? e));
    for (const f of handlers.error) f(err);
  });
  const withId = (fn: (id: number) => Promise<unknown>) => ready.then((r) => fn(r.id)).then(() => {});
  return {
    onData: (f) => handlers.data.push(f),
    onExit: (f) => handlers.exit.push(f),
    onError: (f) => handlers.error.push(f),
    write: (data) => withId((id) => invoke('pty_write', { id, data })),
    resize: (cols, rows) => withId((id) => invoke('pty_resize', { id, cols, rows })),
    kill: () => withId((id) => invoke('pty_kill', { id })),
    pid: ready.then(
      (r) => r.pid,
      () => 0,
    ),
    kind: ready.then(
      (r) => r.kind,
      (): ShellKind => 'posix',
    ),
  };
}

const TIERS = { quick: 'haiku' } as const;

/** Context menu → Tauri menu items. */
async function popupItems(items: PopupItem[]): Promise<unknown[]> {
  const { Submenu, MenuItem, CheckMenuItem, PredefinedMenuItem } = await import('@tauri-apps/api/menu');
  return Promise.all(
    items.map(async (it) => {
      if ('separator' in it) return PredefinedMenuItem.new({ item: 'Separator' });
      if ('items' in it)
        return Submenu.new({ text: it.text, items: (await popupItems(it.items)) as never[] });
      if (it.checked !== undefined)
        return CheckMenuItem.new({ text: it.text, checked: it.checked, action: it.action });
      return MenuItem.new({ text: it.text, action: it.action });
    }),
  );
}

const trayClicks = new Map<string, () => void>();
let trayListening = false;

export const native: Platform = {
  isApp: true,

  async read(key) {
    const text = await invoke<string | null>('storage_read', { key });
    return text === null ? null : JSON.parse(text);
  },
  async write(key, value) {
    await invoke('storage_write', { key, contents: JSON.stringify(value) });
  },
  async clearAll() {
    await invoke('storage_clear');
  },
  async openDataFolder() {
    const { openPath } = await import('@tauri-apps/plugin-opener');
    await openPath(await invoke<string>('storage_dir'));
  },
  async openLogFolder() {
    const { openPath } = await import('@tauri-apps/plugin-opener');
    await openPath(await invoke<string>('log_dir'));
  },

  async pickFiles({ title, filters, multiple = false }) {
    // Raw bytes (tauri::ipc::Response) arrive as an ArrayBuffer.
    return unpackFiles(await invoke<ArrayBuffer>('pick_files', { title, filters, multiple }));
  },
  pickPaths(title) {
    return invoke<string[]>('pick_paths', { title });
  },
  onFileDrop(cb) {
    // Positions arrive in physical pixels; the DOM works in CSS pixels.
    void import('@tauri-apps/api/webview').then(({ getCurrentWebview }) =>
      getCurrentWebview().onDragDropEvent(({ payload: p }) => {
        const r = devicePixelRatio || 1;
        const pos = 'position' in p ? { x: p.position.x / r, y: p.position.y / r } : { x: -1, y: -1 };
        cb({ type: p.type, paths: 'paths' in p ? p.paths : [], ...pos });
      }),
    );
  },
  openText(filter) {
    return invoke<string | null>('open_text', { filter });
  },
  saveAs({ fileName, contents, filter }) {
    return invoke<string | null>('save_as', { fileName, contents, filter });
  },

  osInfo() {
    info ??= invoke('os_info');
    return info;
  },
  async startupDir() {
    return invoke<string | null>('startup_dir').catch(() => null);
  },
  fs: {
    readText: (path) => invoke<string>('fs_read', { path, encoding: 'utf8' }),
    readBase64: (path) => invoke<string>('fs_read', { path, encoding: 'base64' }),
    // Bytes travel as base64, which crosses the IPC well.
    write: (path, data) =>
      data instanceof Uint8Array
        ? invoke('fs_write', { path, b64: toB64(data) })
        : invoke('fs_write', { path, text: data }),
    readdir: (path) => invoke<DirEntry[]>('fs_readdir', { path }),
    stat: (path) => invoke<FileStat>('fs_stat', { path }),
    areFiles: (paths) => invoke<boolean[]>('fs_stat_many', { paths }),
    exists: (path) => invoke<boolean>('fs_exists', { path }),
    mkdir: (path, recursive = false) => invoke('fs_mkdir', { path, recursive }),
    rm: (path) => invoke('fs_rm', { path }),
    copy: (from, to) => invoke('fs_copy', { from, to }),
    trash: (path) => invoke('fs_trash', { path }),
  },
  spawnPty,
  shells: () => invoke<ShellInfo[]>('pty_shells'),
  killAllPtys: () => invoke('pty_kill_all'),
  run(cmd, args, cwd, timeout = 30000) {
    return invoke<RunResult>('run', { cmd, args, cwd, timeoutMs: timeout }).catch((e: unknown) => ({
      code: -1,
      out: '',
      err: String((e as { message?: unknown })?.message ?? e),
    }));
  },
  async sample(prompt, { modelTier, signal, onText, timeout } = {}) {
    if (signal?.aborted) throw named('AbortError');
    // The id comes from Rust, so it never repeats after a reload while another run is going.
    const id = await invoke<number>('sample_new');
    const { Channel } = await core();
    const ch = new Channel<string>();
    let acc = '';
    ch.onmessage = (delta) => {
      acc += delta;
      onText?.(acc);
    };
    const abort = () => void invoke('sample_cancel', { id }).catch(() => {});
    signal?.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = timeout
      ? setTimeout(() => {
          timedOut = true;
          abort();
        }, timeout)
      : undefined;
    const cut = () => (signal?.aborted ? named('AbortError') : timedOut ? named('TimeoutError') : null);
    try {
      const text = await invoke<string>('sample_start', {
        id,
        prompt,
        model: modelTier ? TIERS[modelTier] : null,
        onText: ch,
      });
      const c = cut();
      if (c) throw c;
      return text;
    } catch (e) {
      throw cut() ?? e;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  },
  openPath: (path) => invoke('open_path', { path }),
  watch: (viewer, project) => invoke('watch_set', { viewer: viewer || null, project: project || null }),
  hooksReset: () => invoke('hooks_reset'),
  on(name, f) {
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen<never>(`brisa://${name}`, (e) => f(e.payload)),
    );
  },
  async setTray({ icon, title, tooltip, items }) {
    if (!trayListening) {
      trayListening = true;
      const { listen } = await import('@tauri-apps/api/event');
      await listen<string>('brisa://tray', (e) => trayClicks.get(e.payload)?.());
    }
    trayClicks.clear();
    const list = items.map((m, i) => {
      if (!m.label) return { id: '', label: '' };
      if (m.action) trayClicks.set(`i${i}`, m.action);
      return { id: `i${i}`, label: m.label };
    });
    await invoke('tray_set', {
      icon: icon.replace(/^data:image\/png;base64,/, '') || null,
      title,
      tooltip,
      items: list,
    });
  },
  removeTray: () => invoke('tray_remove'),
  async setBadge(text) {
    const w = await win();
    if ((await native.osInfo()).platform === 'win32')
      return w.setTitle(text ? `(${text}) ${APP.name}` : APP.name);
    return w.setBadgeCount(text ? Number(text) : undefined);
  },
  async windowShow() {
    const w = await win();
    await w.unminimize();
    await w.show();
    await w.setFocus();
  },
  windowMinimize: async () => (await win()).minimize(),
  windowToggleMaximize: async () => (await win()).toggleMaximize(),
  windowClose: async () => (await win()).close(),
  async popupMenu(items) {
    const { Menu } = await import('@tauri-apps/api/menu');
    const m = await Menu.new({ items: (await popupItems(items)) as never[] });
    await m.popup();
  },
  async requestNotifications() {
    const n = await import('@tauri-apps/plugin-notification');
    if (!(await n.isPermissionGranted())) await n.requestPermission();
  },

  openUrl: (url) => invoke('open_url', { url }),
  async notify(title, body) {
    const n = await import('@tauri-apps/plugin-notification');
    const granted = await n.isPermissionGranted();
    if (granted) n.sendNotification({ title, body });
    return granted;
  },
  log(level, message) {
    void import('@tauri-apps/plugin-log').then((l) => {
      const f = { debug: l.debug, info: l.info, warn: l.warn, error: l.error }[level];
      return f(message);
    });
  },

  async version() {
    return (await native.osInfo()).version;
  },
  async checkUpdate() {
    try {
      const { check } = await import('@tauri-apps/plugin-updater');
      const u = await check();
      if (!u) return null;
      return {
        version: u.version,
        notes: u.body,
        async install(onProgress) {
          let total = 0;
          let done = 0;
          await u.downloadAndInstall((e) => {
            if (e.event === 'Started') total = e.data.contentLength ?? 0;
            if (e.event === 'Progress') {
              done += e.data.chunkLength;
              onProgress?.(total ? done / total : null);
            }
          });
          const { relaunch } = await import('@tauri-apps/plugin-process');
          await relaunch();
        },
      };
    } catch (e) {
      // No network, no release yet, or the updater is not configured: not an error for the user.
      native.log('warn', `update check failed: ${e}`);
      return null;
    }
  },

  async setMenu(spec) {
    const { Menu, Submenu, MenuItem, PredefinedMenuItem } = await import('@tauri-apps/api/menu');
    const submenus = await Promise.all(
      spec.map(async (s) =>
        Submenu.new({
          text: s.text,
          items: await Promise.all(
            s.items.map((e) => {
              if ('separator' in e) return PredefinedMenuItem.new({ item: 'Separator' });
              if ('predefined' in e)
                return PredefinedMenuItem.new({
                  item: e.predefined === 'About' ? { About: null } : e.predefined,
                });
              return MenuItem.new({ id: e.id, text: e.text, accelerator: e.accelerator, action: e.action });
            }),
          ),
        }),
      ),
    );
    const menu = await Menu.new({ items: submenus });
    await menu.setAsAppMenu();
  },

  reload() {
    location.reload();
  },
};
