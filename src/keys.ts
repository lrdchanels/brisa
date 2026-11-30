// Brisa's keyboard: every action is a command (commands.ts) so the native menu, the palette and
// the keys run the same thing. The modifier is Ctrl+Shift on Windows and Linux (Ctrl alone belongs
// to the terminal) and ⌘ on macOS.

import { runCommand } from './commands';
import { S } from './state';
import { raw, select } from './views/terminal';

/** e.key (lower case) with the modifier → command id. */
const KEYMAP: Record<string, string> = {
  ',': 'settings.open',
  b: 'files.toggle',
  k: 'palette.open',
  p: 'file.open',
  f: 'find',
  g: 'git.toggle',
  n: 'notes.toggle',
  t: 'session.new',
  w: 'tab.close',
  '=': 'zoom.in',
  '+': 'zoom.in',
  '-': 'zoom.out',
  _: 'zoom.out',
};

/** The modifier and key for labels and menu accelerators. */
export const ACCELERATORS: Record<string, string> = {
  'session.new': 'T',
  'tab.close': 'W',
  'palette.open': 'K',
  'file.open': 'P',
  find: 'F',
  'settings.open': ',',
  'zoom.in': '=',
  'zoom.out': '-',
  'files.toggle': 'B',
  'git.toggle': 'G',
  'notes.toggle': 'N',
};

// The menu and the page can both fire the same thing.
const last: Record<string, number> = {};
export function act(id: string): void {
  const now = Date.now();
  if (now - (last[id] ?? 0) < 200) return;
  last[id] = now;
  void runCommand(id);
}

/** Handles a Brisa shortcut; true if it was one (the caller stops the event there). */
export function keyHandler(e: KeyboardEvent): boolean {
  if (e.type !== 'keydown') return false;
  const mod = S.isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey;
  const k = e.key.toLowerCase();
  if (e.ctrlKey && k === 'tab') {
    act(e.shiftKey ? 'tab.prev' : 'tab.next');
    return true;
  }
  // Shift+Enter: a new line in Claude Code (same as Option+Enter); in a shell Esc would wipe the line.
  if (
    e.key === 'Enter' &&
    e.shiftKey &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.altKey &&
    S.active?.mode !== 'shell' &&
    (e.target as Element | null)?.closest?.('.xterm')
  ) {
    e.preventDefault();
    raw('\x1b\r');
    return true;
  }
  if (!mod) return false;
  if (/^Digit[1-9]$/.test(e.code)) {
    const tab = S.tabs[Number(e.code.slice(-1)) - 1];
    if (tab) select(tab);
    return true;
  }
  if (e.key === 'Backspace') {
    act('line.wipe');
    return true;
  }
  // The comma by its key code: with Shift on a US keyboard e.key would be "<".
  if (e.code === 'Comma') {
    act('settings.open');
    return true;
  }
  const id = KEYMAP[k];
  if (id) {
    act(id);
    return true;
  }
  if (!S.isMac && k === 'c' && S.active) {
    act('terminal.copy');
    return true;
  }
  if (!S.isMac && k === 'v' && S.active) {
    act('terminal.paste');
    return true;
  }
  return false;
}

export function installKeys(): void {
  document.addEventListener(
    'keydown',
    (e) => {
      const target = e.target as Element | null;
      // Reloading the page would close every terminal: F5 and Ctrl/Cmd+R do nothing outside one.
      if (
        e.key === 'F5' ||
        ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r' && !target?.closest?.('.xterm'))
      ) {
        e.preventDefault();
        return;
      }
      if (target?.closest?.('.xterm, input, textarea')) return;
      if (keyHandler(e)) e.preventDefault();
    },
    true,
  );
  // No browser context menu (Reload, Inspect…), except in text boxes or with text selected.
  document.addEventListener('contextmenu', (e) => {
    if (!(e.target as Element | null)?.closest?.('input, textarea') && !getSelection()?.toString())
      e.preventDefault();
  });
}
