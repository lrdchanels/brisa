// Browser implementation of the platform, for `npm run dev` without Tauri, unit tests and E2E
// tests. Storage goes to localStorage; the filesystem is an in-memory demo project, terminals are
// a tiny echo shell, git answers with canned output and `claude -p` with a fixed text.
// Keep it deterministic: tests and agents rely on it to exercise the UI without a native build.

import { APP } from '../app.config';
import { t } from '../i18n';
import type { DirEntry, Platform, Pty, RunResult } from './types';

const prefix = `${APP.id}:`;
export const DEMO_HOME = '/home/demo';
export const DEMO_PROJECT = `${DEMO_HOME}/proyecto`;

/* ---------- in-memory files ---------- */

const files = new Map<string, string>([
  [`${DEMO_PROJECT}/README.md`, '# Proyecto de demostración\n\nAbierto en el navegador, sin Tauri.\n'],
  [`${DEMO_PROJECT}/package.json`, '{\n  "scripts": { "dev": "vite", "test": "vitest" }\n}\n'],
  [`${DEMO_PROJECT}/src/main.ts`, 'export const hello = (name: string) => "Hola, " + name;\n'],
  [`${DEMO_PROJECT}/src/util.ts`, 'export const twice = (n: number) => n * 2;\n'],
]);
const dirs = new Set<string>([DEMO_HOME, `${DEMO_HOME}/.claude`, DEMO_PROJECT, `${DEMO_PROJECT}/src`]);

const norm = (p: string) => p.replace(/^~(?=\/|$)/, DEMO_HOME).replace(/\/+$/, '') || '/';
const notFound = (p: string) => Object.assign(new Error(`not found: ${p}`), { kind: 'not_found' });

function listDir(path: string): DirEntry[] {
  const p = norm(path);
  if (!dirs.has(p)) throw notFound(p);
  const names = new Map<string, boolean>();
  for (const d of dirs)
    if (d.startsWith(`${p}/`) && !d.slice(p.length + 1).includes('/')) names.set(d.slice(p.length + 1), true);
  for (const f of files.keys())
    if (f.startsWith(`${p}/`) && !f.slice(p.length + 1).includes('/'))
      names.set(f.slice(p.length + 1), false);
  return [...names].map(([name, isDirectory]) => ({
    name,
    isDirectory,
    isFile: !isDirectory,
    isSymbolicLink: false,
  }));
}

/* ---------- canned git ---------- */

const STATUS = [
  '# branch.oid 1a2b3c4d5e6f',
  '# branch.head main',
  '# branch.upstream origin/main',
  '# branch.ab +1 -0',
  '1 .M N... 100644 100644 100644 aaa bbb src/main.ts',
  '? notas.txt',
  '',
].join('\0');

function git(args: string[], cwd: string): RunResult {
  const ok = (out = ''): RunResult => ({ code: 0, out, err: '' });
  const a = args.filter((x, i) => !(x === '-c' || args[i - 1] === '-c'));
  const inRepo = norm(cwd).startsWith(DEMO_PROJECT);
  if (!inRepo) return { code: 128, out: '', err: 'fatal: not a git repository' };
  switch (a[0]) {
    case 'rev-parse':
      return a.includes('--show-toplevel') ? ok(`${DEMO_PROJECT}\n`) : { code: 1, out: '', err: '' };
    case 'status':
      return ok(a.includes('--porcelain=v2') ? STATUS : '');
    case 'log':
      return ok('1a2b3c4\tAñade el saludo\thace 2 horas\n9f8e7d6\tPrimer commit\thace 3 días\n');
    case 'branch':
      return ok(a.includes('-r') ? 'origin/main\n' : 'main\n');
    case 'worktree':
      return ok(`worktree ${DEMO_PROJECT}\nHEAD 1a2b3c4d5e6f\nbranch refs/heads/main\n\n`);
    case 'ls-files':
      return ok(
        a.includes('--others') ? '' : ['README.md', 'package.json', 'src/main.ts', 'src/util.ts'].join('\0'),
      );
    case 'diff':
      return ok(
        a.includes('--stat')
          ? ' src/main.ts | 2 +-\n'
          : 'diff --git a/src/main.ts b/src/main.ts\n@@ -1 +1 @@\n-export const hello = (name: string) => name;\n+export const hello = (name: string) => "Hola, " + name;\n',
      );
    case 'remote':
      return ok('origin\n');
    default:
      return ok();
  }
}

/* ---------- echo terminal ---------- */

function echoPty(cwd: string): Pty {
  const data: ((b: Uint8Array) => void)[] = [];
  const exit: ((c: number) => void)[] = [];
  const enc = new TextEncoder();
  const emit = (s: string) =>
    setTimeout(() => {
      for (const f of data) f(enc.encode(s));
    }, 0);
  const prompt = () => emit(`\x1b]7;file://localhost${norm(cwd)}\x07\x1b[32m${norm(cwd)}\x1b[0m $ `);
  let line = '';
  prompt();
  return {
    onData: (f) => data.push(f),
    onExit: (f) => exit.push(f),
    onError: () => {},
    async write(s) {
      for (const ch of s) {
        if (ch === '\r') {
          const cmd = line.trim();
          line = '';
          emit('\r\n');
          if (cmd === 'exit') {
            setTimeout(() => {
              for (const f of exit) f(0);
            }, 0);
            return;
          }
          if (cmd) emit(`${cmd.startsWith('claude') ? t('common.claudeCodeNotAvailable') : cmd}\r\n`);
          prompt();
        } else if (ch === '\x7f') {
          if (line) {
            line = line.slice(0, -1);
            emit('\b \b');
          }
        } else if (ch >= ' ') {
          line += ch;
          emit(ch);
        }
      }
    },
    async resize() {},
    async kill() {},
    pid: Promise.resolve(1),
    kind: Promise.resolve('posix'),
  };
}

/* ---------- dialogs ---------- */

function pick(accept: string, multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', multiple, accept });
    input.addEventListener('change', () => resolve([...(input.files ?? [])]));
    input.addEventListener('cancel', () => resolve([]));
    input.click();
  });
}

const accept = (extensions: string[]) => extensions.map((e) => `.${e}`).join(',');
const listeners = new Map<string, ((p: unknown) => void)[]>();

export const browser: Platform = {
  isApp: false,

  async read(key) {
    const text = localStorage.getItem(prefix + key);
    return text === null ? null : JSON.parse(text);
  },
  async write(key, value) {
    localStorage.setItem(prefix + key, JSON.stringify(value));
  },
  async clearAll() {
    for (const k of Object.keys(localStorage)) if (k.startsWith(prefix)) localStorage.removeItem(k);
  },
  async openDataFolder() {
    alert(t('browser.dataFolder'));
  },
  async openLogFolder() {
    alert(t('browser.dataFolder'));
  },

  async pickFiles({ filters, multiple = false }) {
    const picked = await pick(accept(filters.flatMap((f) => f.extensions)), multiple);
    return Promise.all(
      picked.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })),
    );
  },
  async pickPaths() {
    return [];
  },
  // The browser has no paths: drops go through the HTML5 events (views/links.ts).
  onFileDrop() {},
  async openText(filter) {
    const [f] = await pick(accept(filter.extensions), false);
    return f ? f.text() : null;
  },
  async saveAs({ fileName, contents }) {
    const url = URL.createObjectURL(new Blob([contents]));
    const a = Object.assign(document.createElement('a'), { href: url, download: fileName });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return fileName;
  },

  async osInfo() {
    return { platform: 'linux', home: DEMO_HOME, tmp: '/tmp', exe: '/opt/brisa/brisa', version: 'dev' };
  },
  async startupDir() {
    return null;
  },
  fs: {
    async readText(path) {
      const f = files.get(norm(path));
      if (f === undefined) throw notFound(path);
      return f;
    },
    async readBase64(path) {
      return btoa(await browser.fs.readText(path));
    },
    async write(path, value) {
      const p = norm(path);
      files.set(p, typeof value === 'string' ? value : new TextDecoder().decode(value));
      for (let d = p.slice(0, p.lastIndexOf('/')); d.length > 1; d = d.slice(0, d.lastIndexOf('/')))
        dirs.add(d);
    },
    async readdir(path) {
      return listDir(path);
    },
    async stat(path) {
      const p = norm(path);
      if (dirs.has(p)) return { size: 0, mtimeMs: 0, isFile: false, isDirectory: true };
      const f = files.get(p);
      if (f === undefined) throw notFound(path);
      return { size: f.length, mtimeMs: 0, isFile: true, isDirectory: false };
    },
    async areFiles(paths) {
      return paths.map((p) => files.has(norm(p)));
    },
    async exists(path) {
      return files.has(norm(path)) || dirs.has(norm(path));
    },
    async mkdir(path) {
      dirs.add(norm(path));
    },
    async rm(path) {
      files.delete(norm(path));
      dirs.delete(norm(path));
    },
    async copy(from, to) {
      await browser.fs.write(to, await browser.fs.readText(from));
    },
    async trash(path) {
      files.delete(norm(path));
    },
  },
  spawnPty: (opts) => echoPty(opts.cwd),
  async shells() {
    return [
      { id: 'bash', label: 'bash' },
      { id: 'zsh', label: 'zsh' },
    ];
  },
  async killAllPtys() {},
  async run(cmd, args, cwd) {
    return cmd === 'git' ? git(args, cwd) : { code: 0, out: '', err: '' };
  },
  async sample(_prompt, { onText, signal } = {}) {
    const text = 'feat: saluda por el nombre';
    onText?.(text);
    if (signal?.aborted) throw Object.assign(new Error('AbortError'), { name: 'AbortError' });
    return text;
  },
  async openPath() {},
  async watch() {},
  async hooksReset() {},
  on(name, f) {
    listeners.set(name, [...(listeners.get(name) ?? []), f as (p: unknown) => void]);
  },
  async setTray() {},
  async removeTray() {},
  async setBadge(text) {
    document.title = text ? `(${text}) ${APP.name}` : APP.name;
  },
  async windowShow() {},
  async windowMinimize() {},
  async windowToggleMaximize() {},
  async windowClose() {},
  async popupMenu() {},
  async requestNotifications() {
    if ('Notification' in window && Notification.permission === 'default')
      await Notification.requestPermission();
  },

  async openUrl(url) {
    if (/^https?:\/\//.test(url)) window.open(url, '_blank', 'noopener');
  },
  async notify(title, body) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return false;
    new Notification(title, { body });
    return true;
  },
  log(level, message) {
    console[level === 'debug' ? 'debug' : level](`[${APP.id}] ${message}`);
  },

  async version() {
    return 'dev';
  },
  async checkUpdate() {
    return null;
  },
  async setMenu() {},
  reload() {
    location.reload();
  },
};

/** For E2E tests and the DevTools console: sends a platform event as Rust would. */
export function emitBrowserEvent(name: string, payload: unknown): void {
  for (const f of listeners.get(name) ?? []) f(payload);
}
