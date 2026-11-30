// The shell: loads the stored documents, paints the window, wires every view, registers the
// commands (keys, native menu, palette), restores the saved tabs and checks for updates.
// Views live in src/views/ and each paints its own part of the window.

import { APP } from './app.config';
import { registerCommand, runCommand } from './commands';
import { getLocale, setLocale, t } from './i18n';
import { ACCELERATORS, act, installKeys } from './keys';
import { errorMessage } from './lib/errors';
import { platform, type Update } from './platform';
import { byId, prefs, S, saveConfig, ui } from './state';
import { store } from './store';
import { installCrashHandler } from './ui/crash';
import { el, html } from './ui/html';
import { paintShell, welcomeHint } from './ui/shell';
import { toast } from './ui/toast';
import { initDock } from './views/dock';
import { initExplorer, toggleFiles } from './views/explorer';
import { initFind, openFind } from './views/find';
import { gitSoon, initGit, toggleGit } from './views/git';
import { initIntegration } from './views/integration';
import { go, initLauncher, openLauncher } from './views/launcher';
import { attach, cleanTemp, initLinks } from './views/links';
import { initNotes, toggleNotes } from './views/notes';
import { trayUpdate } from './views/notify';
import { initPalette, openFiles, openPal } from './views/palette';
import { applyAccent, initSettings, openSettings } from './views/settings';
import { modName, renderTabs } from './views/tabs';
import { initTasks } from './views/tasks';
import {
  applyFont,
  close,
  copySel,
  initTerminal,
  nextTab,
  pasteClip,
  raw,
  restoreSession,
  select,
  WIPE,
  zoom,
} from './views/terminal';
import { initViewer, loadViewer, openViewFind } from './views/viewer';

/* ---------- commands ---------- */

function registerCommands(): void {
  const cmd = (id: string, run: () => unknown) => registerCommand({ id, run });
  cmd('session.new', () => openLauncher());
  cmd('tab.close', () => close());
  cmd('tab.next', () => nextTab(1));
  cmd('tab.prev', () => nextTab(-1));
  cmd('git.toggle', () => toggleGit());
  cmd('files.toggle', () => toggleFiles());
  cmd('notes.toggle', () => toggleNotes());
  cmd('palette.open', () => openPal());
  cmd('file.open', () => openFiles());
  cmd('settings.open', () => openSettings());
  cmd('find', () => (byId('gdiff').contains(document.activeElement) ? openViewFind() : openFind()));
  cmd('line.wipe', () => raw(WIPE));
  cmd('zoom.in', () => zoom(1));
  cmd('zoom.out', () => zoom(-1));
  cmd('terminal.copy', () => copySel());
  cmd('terminal.paste', () => pasteClip(attach));
  cmd('updates.install', () => installUpdate());
}

/* ---------- native menu (macOS: the window has its own title bar elsewhere) ---------- */

async function buildMenu(): Promise<void> {
  if (!S.isMac) return;
  const item = (id: string, text: string) => ({
    id,
    text,
    accelerator: ACCELERATORS[id] ? `CmdOrCtrl+${ACCELERATORS[id]}` : undefined,
    action: () => act(id),
  });
  try {
    await platform.setMenu([
      {
        text: APP.name,
        items: [
          { predefined: 'About' },
          { separator: true },
          { predefined: 'Hide' },
          { predefined: 'HideOthers' },
          { separator: true },
          { predefined: 'Quit' },
        ],
      },
      {
        text: t('common.session'),
        items: [
          item('session.new', t('common.newSession')),
          item('tab.close', t('common.closeTab')),
          { separator: true },
          item('palette.open', t('common.commandPalette')),
          item('file.open', t('common.openFile')),
          item('find', t('app.find')),
          { separator: true },
          item('settings.open', t('app.brisaSettings')),
        ],
      },
      {
        text: t('app.edit'),
        items: [
          { predefined: 'Undo' },
          { predefined: 'Redo' },
          { separator: true },
          { predefined: 'Cut' },
          { predefined: 'Copy' },
          { predefined: 'Paste' },
          { predefined: 'SelectAll' },
        ],
      },
      {
        text: t('app.view'),
        items: [
          item('zoom.in', t('common.biggerText')),
          item('zoom.out', t('common.smallerText')),
          { separator: true },
          item('files.toggle', t('app.fileExplorer')),
          item('git.toggle', t('app.gitPanel')),
          item('notes.toggle', t('notes.title')),
        ],
      },
    ]);
  } catch (e) {
    platform.log('warn', `menu: ${errorMessage(e)}`);
  }
}

/* ---------- updates ---------- */

let update: Update | null = null;

async function checkUpdate(): Promise<void> {
  update = await platform.checkUpdate();
  if (!update) return;
  const v = update.version;
  const row = el(
    html`<span class="supd">${t('app.newVersionAvailable', { version: v })} <button class="gbtn" data-action="updates.install">${t('app.installRestart')}</button></span>`,
  );
  byId('sver').after(row);
  toast(t('app.newVersionBrisaAvailable', { version: v }));
}

async function installUpdate(): Promise<void> {
  const u = update;
  if (!u) return;
  toast(t('app.downloadingUpdate'));
  try {
    await u.install((p) => {
      if (p !== null) toast(t('app.downloadingUpdate2', { percent: Math.round(p * 100) }));
    });
  } catch (e) {
    toast(t('app.couldNotUpdate', { error: errorMessage(e) }), 'error');
  }
}

/* ---------- resizable panels ---------- */

// A grip between each panel and the terminal; the width is saved and a double click resets it.
function grips(): void {
  const panels: [string, 'left' | 'right', number][] = [
    ['files', 'right', 160],
    ['gdiff', 'left', 240],
    ['git', 'left', 260],
    ['notes', 'left', 200],
  ];
  for (const [id, side, min] of panels) {
    const panel = byId(id);
    const grip = el(html`<div class="grip" title="${t('app.dragResizeDoubleClick')}"></div>`);
    if (side === 'right') panel.after(grip);
    else panel.before(grip);
    const w = ui().widths[id];
    if (w) panel.style.width = `${w}px`;
    const save = (v: number) =>
      saveConfig((c) => {
        c.ui.widths[id] = v;
      });
    grip.onpointerdown = (e) => {
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      grip.classList.add('on');
      const x0 = e.clientX;
      const w0 = panel.offsetWidth;
      grip.onpointermove = (m) => {
        const d = side === 'right' ? m.clientX - x0 : x0 - m.clientX;
        panel.style.width = `${Math.max(min, Math.min(innerWidth * 0.7, w0 + d))}px`;
      };
      grip.onpointerup = () => {
        grip.onpointermove = null;
        grip.classList.remove('on');
        save(panel.offsetWidth);
      };
    };
    grip.ondblclick = () => {
      panel.style.width = '';
      save(0);
    };
  }
}

/* ---------- window ---------- */

function windowEvents(): void {
  byId('wmin').onclick = () => void platform.windowMinimize();
  byId('wmax').onclick = () => void platform.windowToggleMaximize();
  byId('wclose').onclick = () => void platform.windowClose();
  byId('wbtn').hidden = false;
  byId('wbtn').onclick = () => void openLauncher();
  document.addEventListener('click', (ev) => {
    const b = (ev.target as Element).closest<HTMLElement>('[data-action]');
    if (b?.dataset.action) void runCommand(b.dataset.action);
  });
  window.addEventListener('blur', () => {
    S.focused = false;
  });
  window.addEventListener('focus', () => {
    S.focused = true;
    // Clicking a notification brings Brisa to the front: go to the tab that sent it (if recent,
    // still open, and the active one has nothing pending).
    const n = S.lastNotified;
    S.lastNotified = null;
    if (n && Date.now() - n.at < 120000 && !n.tab.closed && n.tab !== S.active && !S.active?.status)
      select(n.tab);
    if (S.active?.status) {
      S.active.status = '';
      renderTabs();
    }
    gitSoon(); // whatever changed while you were away
  });
}

/* ---------- start ---------- */

export async function start(): Promise<void> {
  installCrashHandler();
  registerCommands();
  let loadError: unknown = null;
  try {
    await store.load();
  } catch (e) {
    loadError = e;
  }
  setLocale(prefs().locale);
  const info = await platform.osInfo();
  S.plat = info.platform;
  S.exe = info.exe;
  S.home = info.home;
  S.tmp = info.tmp;
  S.isMac = info.platform === 'darwin';
  document.documentElement.classList.toggle('mac', S.isMac);
  // After a reload the previous page's terminals have no owner.
  await platform.killAllPtys().catch(() => {});
  paintShell();
  byId('welcome').append(welcomeHint(modName()));
  installKeys();
  windowEvents();
  initTerminal();
  initFind();
  initLauncher();
  initGit();
  initTasks();
  initViewer();
  initExplorer();
  initNotes();
  initLinks();
  initPalette();
  initSettings();
  initDock();
  grips();
  if (loadError) toast(t('app.couldNotReadSaved', { error: errorMessage(loadError) }), 'error');
  await buildMenu();
  await initIntegration();
  applyAccent();
  await applyFont();
  // `brisa <folder>` with Brisa already open (or "Open with" in the file manager).
  platform.on('open', (dir) => void go('restore', dir));
  await restoreSession(
    await platform.startupDir(),
    (dir) => void go('restore', dir),
    () => void openLauncher(),
  );
  if (prefs().tray) trayUpdate();
  // What is not urgent, after opening the tabs: clean old attachments and prepare the viewer.
  setTimeout(() => {
    void cleanTemp(7);
    void loadViewer().catch(() => {});
  }, 3000);
  if (platform.isApp && prefs().updates) setTimeout(() => void checkUpdate(), 6000);
  document.documentElement.lang = getLocale();
}

// Debug handle for the DevTools console in development (and the E2E tests).
if (import.meta.env.DEV) Object.assign(window, { __app: { S, store, platform, runCommand } });
