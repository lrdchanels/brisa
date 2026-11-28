// The settings dialog: terminal font, shell, language, accent colour, notifications, sound, tray,
// the Claude Code integration, and exporting/importing the configuration.

import { APP } from '../app.config';
import { LOCALE_NAMES, LOCALES, type LocalePreference, t } from '../i18n';
import { textOn } from '../lib/usage';
import { platform } from '../platform';
import { byId, prefs, S, saveConfig } from '../state';
import { DEFAULT_ACCENT, InvalidBackupError, NewerVersionError, store } from '../store';
import { el, html } from '../ui/html';
import { integrated, setIntegration } from './integration';
import { askNotif, beep, resetTray, trayUpdate } from './notify';
import { applyFont, applyTermTheme, working } from './terminal';

/** Accent presets; the values live in tokens.css (--accent-*). */
const ACCENTS = ['indigo', 'blue', 'cyan', 'green', 'amber', 'coral', 'pink', 'violet'] as const;
const accentName = (n: (typeof ACCENTS)[number]): string =>
  ({
    indigo: t('common.indigo'),
    blue: t('common.blue'),
    cyan: t('common.cyan'),
    green: t('common.green'),
    amber: t('settings.amber'),
    coral: t('common.coral'),
    pink: t('common.pink'),
    violet: t('settings.violet'),
  })[n];
const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const accentValue = (n: string) => cssVar(`--accent-${n}`).toLowerCase();

const FONTS = [
  'JetBrains Mono',
  'Fira Code',
  'IBM Plex Mono',
  'Source Code Pro',
  'Cascadia Code',
  'Commit Mono',
  'Geist Mono',
  'Inconsolata',
  'Roboto Mono',
  'Ubuntu Mono',
  'Victor Mono',
];

const sq = <T extends HTMLElement = HTMLElement>(s: string) => {
  const n = document.querySelector<T>(`#set ${s}`);
  if (!n) throw new Error(`Missing element: #set ${s}`);
  return n;
};

function smsg(text: string, bad = false): void {
  const m = sq('#smsg');
  m.textContent = text;
  m.className = bad ? 'bad' : '';
}

/* ---------- accent ---------- */

/** The UI takes the accent from --acc (other tones derive from it in CSS); the terminal from its theme. */
export function applyAccent(): void {
  const a = prefs().accent;
  const root = document.documentElement.style;
  root.setProperty('--acc', a);
  root.setProperty('--acc-on', textOn(a, cssVar('--acc-on-dark'), cssVar('--acc-on-light')));
  applyTermTheme();
  paintAccent();
}

function paintAccent(): void {
  const a = prefs().accent;
  for (const b of document.querySelectorAll<HTMLElement>('#saccents .sw'))
    b.classList.toggle('on', b.dataset.c === a);
  const pick = document.querySelector<HTMLInputElement>('#saccent');
  if (pick) {
    pick.value = a;
    pick.parentElement?.classList.toggle('on', !ACCENTS.some((n) => accentValue(n) === a));
  }
}

function setAccent(c: string): void {
  const v = /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : DEFAULT_ACCENT;
  saveConfig((cfg) => {
    cfg.preferences.accent = v;
  });
  applyAccent();
}

/* ---------- dialog ---------- */

export async function openSettings(): Promise<void> {
  const p = prefs();
  sq<HTMLSelectElement>('#sfont').value = p.font;
  sq<HTMLSelectElement>('#slang').value = p.locale;
  const shells = await platform.shells().catch(() => []);
  const shell = sq<HTMLSelectElement>('#sshell');
  shell.replaceChildren(
    ...[{ id: '', label: t('settings.automatic') }, ...shells].map((s) =>
      el(html`<option value="${s.id}">${s.id === 'cmd' ? t('settings.commandPromptCmd') : s.label}</option>`),
    ),
  );
  shell.value = shells.some((s) => s.id === p.shell) ? p.shell : '';
  sq<HTMLInputElement>('#snotify').checked = p.notify;
  sq<HTMLInputElement>('#ssound').checked = p.sound;
  sq<HTMLInputElement>('#stray').checked = p.tray;
  sq('#sver').textContent = `${APP.name} ${await platform.version()}`;
  paintAccent();
  smsg('');
  paintIntegration();
  byId('set').classList.add('on');
  sq('#sclose').focus();
}

function closeSettings(): void {
  byId('set').classList.remove('on');
  S.active?.term.focus();
}

function paintIntegration(): void {
  sq('#sint').textContent = integrated() ? t('settings.turnOff') : t('common.turn');
  sq('#sintst').textContent = integrated()
    ? t('settings.exactAlertsWhenClaude')
    : t('settings.addsHooksStatuslineClaude');
}

/** Language and import apply by reloading (tabs restore themselves, each with its conversation);
 *  but reloading closes what is running: if Claude works in a tab, it waits for the next start. */
function reloadOrLater(laterText: string, shellsText: string): void {
  if (S.tabs.some(working)) {
    smsg(laterText);
    return;
  }
  // A shell may run something (npm run dev…) Brisa cannot see: not closed without warning.
  if (S.tabs.some((tab) => tab.mode === 'shell' && !tab.dead)) {
    smsg(shellsText);
    return;
  }
  smsg(t('settings.reloading'));
  setTimeout(() => platform.reload(), 300);
}

const backupFilter = () => ({ name: t('settings.brisaConfiguration'), extensions: ['json'] });

async function exportConfig(): Promise<void> {
  try {
    if (
      await platform.saveAs({
        fileName: 'brisa-config.json',
        contents: store.backup(),
        filter: backupFilter(),
      })
    )
      smsg(t('settings.settingsExported'));
  } catch (e) {
    smsg(String((e as { message?: unknown })?.message ?? e), true);
  }
}

async function importConfig(): Promise<void> {
  const text = await platform.openText(backupFilter()).catch(() => null);
  if (!text) return;
  try {
    await store.restore(text);
  } catch (e) {
    if (e instanceof InvalidBackupError) smsg(t('settings.thatsNotBrisaSettings'), true);
    else if (e instanceof NewerVersionError) smsg(t('settings.configurationFromNewerVersion'), true);
    else smsg(String((e as { message?: unknown })?.message ?? e), true);
    return;
  }
  reloadOrLater(t('settings.settingsImportedClaudeWorking'), t('settings.settingsImportedThereAre'));
}

export function initSettings(): void {
  sq('#sfont').replaceChildren(
    ...FONTS.map((f) => el(html`<option>${f}</option>`)),
    el(html`<option value="system">${t('settings.system')}</option>`),
  );
  sq('#slang').replaceChildren(
    el(html`<option value="system">${t('settings.system')}</option>`),
    ...LOCALES.map((l) => el(html`<option value="${l}">${LOCALE_NAMES[l]}</option>`)),
  );
  const swc = sq('#saccents .swc');
  sq('#saccents').replaceChildren(
    ...ACCENTS.map((n) => {
      const c = accentValue(n);
      const b = el<HTMLButtonElement>(
        html`<button class="sw" type="button" title="${accentName(n)}" aria-label="${accentName(n)}" data-c="${c}"></button>`,
      );
      b.style.setProperty('--c', c);
      b.onclick = () => setAccent(c);
      return b;
    }),
    swc,
  );
  sq<HTMLInputElement>('#saccent').oninput = (e) => setAccent((e.target as HTMLInputElement).value);
  sq<HTMLSelectElement>('#sfont').onchange = (e) => {
    const font = (e.target as HTMLSelectElement).value;
    saveConfig((c) => {
      c.preferences.font = font;
    });
    void applyFont();
  };
  sq<HTMLInputElement>('#snotify').onchange = (e) => {
    const on = (e.target as HTMLInputElement).checked;
    saveConfig((c) => {
      c.preferences.notify = on;
    });
    if (on) askNotif();
  };
  sq<HTMLInputElement>('#ssound').onchange = (e) => {
    const on = (e.target as HTMLInputElement).checked;
    saveConfig((c) => {
      c.preferences.sound = on;
    });
    if (on) beep();
  };
  sq<HTMLInputElement>('#stray').onchange = (e) => {
    const on = (e.target as HTMLInputElement).checked;
    saveConfig((c) => {
      c.preferences.tray = on;
    });
    if (on) {
      resetTray();
      trayUpdate();
    } else void platform.removeTray().catch(() => {});
  };
  sq<HTMLSelectElement>('#sshell').onchange = (e) => {
    const shell = (e.target as HTMLSelectElement).value;
    saveConfig((c) => {
      c.preferences.shell = shell;
    });
    smsg(t('settings.willUsedNewTabs'));
  };
  sq<HTMLSelectElement>('#slang').onchange = (e) => {
    const locale = (e.target as HTMLSelectElement).value as LocalePreference;
    void store.config
      .update((c) => {
        c.preferences.locale = locale;
      })
      .then(() =>
        reloadOrLater(t('settings.claudeWorkingLanguageWill'), t('settings.thereAreOpenTerminals')),
      );
  };
  sq('#sexport').onclick = () => void exportConfig();
  sq('#simport').onclick = () => void importConfig();
  sq('#sint').onclick = async () => {
    try {
      const on = !integrated();
      await setIntegration(on);
      smsg(on ? t('common.integrationClaudeSessionsAre') : t('settings.integrationRemovedBackScreen'));
    } catch (e) {
      smsg(String((e as { message?: unknown })?.message ?? e), true);
    }
    paintIntegration();
  };
  sq('#sclose').onclick = closeSettings;
  byId('set').onclick = (e) => {
    if ((e.target as HTMLElement).id === 'set') closeSettings();
  };
  byId('set').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSettings();
  });
  byId('cfgbtn').onclick = () => void openSettings();
}
