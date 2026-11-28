// Telling you about Claude: system notifications, a short beep, and the tray icon (menu bar on
// macOS) with every tab and its state.

import { t } from '../i18n';
import { platform } from '../platform';
import { prefs, S, type Tab } from '../state';
import { openLauncher } from './launcher';
import { label, select, working } from './terminal';

/** Permission to notify is asked after a click, never on start. */
export function askNotif(): void {
  if (prefs().notify) void platform.requestNotifications().catch(() => {});
}

let actx: AudioContext | null = null;

export function beep(): void {
  try {
    actx ??= new AudioContext();
    const o = actx.createOscillator();
    const g = actx.createGain();
    const now = actx.currentTime;
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.08, now);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);
    o.connect(g).connect(actx.destination);
    o.start();
    o.stop(now + 0.25);
  } catch {}
}

/** Remembers the tab: coming back to Brisa through the notification opens it. */
export function notify(tab: Tab, text: string): void {
  S.lastNotified = { tab, at: Date.now() };
  if (prefs().sound) beep();
  if (prefs().notify) void platform.notify('Brisa', `${label(tab)}: ${text}`).catch(() => {});
}

/* ---------- tray ---------- */

let traySig = '';
let trayPng: string | null = null;

/** The macOS menu bar glyph (a prompt, ">_"), drawn once; macOS tints it as a template image. */
function trayIcon(): string {
  if (trayPng) return trayPng;
  const c = document.createElement('canvas');
  c.width = 36;
  c.height = 36;
  const g = c.getContext('2d');
  if (!g) return '';
  // A template image: only the alpha channel counts, any opaque colour works.
  g.strokeStyle = 'black';
  g.lineWidth = 4;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.beginPath();
  g.moveTo(7, 9);
  g.lineTo(16, 18);
  g.lineTo(7, 27);
  g.stroke();
  g.beginPath();
  g.moveTo(20, 27);
  g.lineTo(30, 27);
  g.stroke();
  trayPng = c.toDataURL('image/png');
  return trayPng;
}

/** Updated with every tab repaint; "working" counts after 3 s, so it looks again then. */
export function trayLater(): void {
  if (prefs().tray) setTimeout(trayUpdate, 3100);
}

export function resetTray(): void {
  traySig = '';
}

export function trayUpdate(): void {
  if (!prefs().tray) return;
  const busyNow = (tab: Tab) => working(tab) && tab.status !== 'ask' && Date.now() - tab.since > 3000;
  const ask = S.tabs.filter((tab) => tab.status === 'ask').length;
  const work = S.tabs.filter(busyNow).length;
  const title = ask
    ? ask > 1
      ? t('tray.need', { n: ask })
      : t('tray.needs', { n: ask })
    : work
      ? t('tray.working', { n: work })
      : '';
  const mark = (tab: Tab) =>
    tab.status === 'ask' ? '● ' : busyNow(tab) ? '◐ ' : tab.status === 'ready' ? '✓ ' : '    ';
  const show = () => void platform.windowShow().catch(() => {});
  const items = [
    ...S.tabs.map((tab) => ({
      label: mark(tab) + label(tab),
      action: () => {
        show();
        select(tab);
      },
    })),
    ...(S.tabs.length ? [{}] : []),
    {
      label: t('common.newSession'),
      action: () => {
        show();
        void openLauncher();
      },
    },
    { label: t('tray.showBrisa'), action: show },
  ];
  const sig = `${title}|${items.map((m) => ('label' in m ? m.label : '')).join('|')}`;
  if (sig === traySig) return;
  traySig = sig;
  platform
    .setTray({ icon: trayIcon(), title, tooltip: title || t('tray.nothingRunning'), items })
    .catch(() => {
      traySig = '';
    });
}
