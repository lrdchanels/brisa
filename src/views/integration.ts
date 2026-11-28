// The Claude Code integration: hooks and a statusLine in ~/.claude/settings.json (a backup goes to
// settings.json.brisa-bak first) that call Brisa's executable. Their events arrive from Rust:
// exact "finished", "asks for permission" and "edited a file", the conversation of each tab, and
// the usage meters. Without it, Brisa guesses Claude's state from the screen.

import { t } from '../i18n';
import {
  applyHooks,
  applyStatusLine,
  exeCmd,
  hooksCurrent,
  hooksIn,
  isOurStatus,
  parseSettings,
  type Settings,
} from '../lib/claude-settings';
import { errorKind } from '../lib/errors';
import { isAbsolute, normP } from '../lib/paths';
import { platform } from '../platform';
import { byId, integ, S, saveConfig, type Tab } from '../state';
import { store } from '../store';
import { toast } from '../ui/toast';
import { renderUsage, watchLimits } from './dock';
import { renderFiles } from './explorer';
import { gitSoon } from './git';
import { notify } from './notify';
import { renderTabs } from './tabs';
import { rememberSession, startTurn } from './terminal';

const CLAUDE_SETTINGS = '~/.claude/settings.json';
const PREV_STATUS = '~/.brisa/prev-statusline.json';

async function readClaudeSettings(): Promise<{ text: string; obj: Settings }> {
  let text = '';
  try {
    text = await platform.fs.readText(CLAUDE_SETTINGS);
  } catch (e) {
    if (errorKind(e) !== 'not_found') throw e;
  }
  try {
    return { text, obj: parseSettings(text) };
  } catch {
    throw new Error(t('integration.claudeSettingsJsonIsnt'));
  }
}

/** The .brisa-bak copy is the file as it was before Brisa first touched it: never overwritten
 *  (turning it on writes twice, hooks and statusLine, and the second copy would not be the original). */
async function writeClaudeSettings(text: string, obj: Settings): Promise<void> {
  const bak = `${CLAUDE_SETTINGS}.brisa-bak`;
  if (text && !(await platform.fs.exists(bak).catch(() => false))) await platform.fs.write(bak, text);
  await platform.fs.mkdir('~/.claude', true).catch(() => {});
  await platform.fs.write(CLAUDE_SETTINGS, `${JSON.stringify(obj, null, 2)}\n`);
}

async function setHooks(on: boolean): Promise<void> {
  const { text, obj } = await readClaudeSettings();
  await writeClaudeSettings(text, applyHooks(obj, on, S.exe));
}

/** «brisa status» saves what Claude Code sends per tab and prints "model · effort", or what your
 *  previous statusLine prints (it gets the same input). */
async function setUsage(on: boolean): Promise<void> {
  const { text, obj } = await readClaudeSettings();
  const had = integ().prevStatus;
  const wasOurs = isOurStatus(obj.statusLine);
  const prev = applyStatusLine(obj, on, S.exe, had);
  if (on) {
    if (prev?.command) await platform.fs.write(PREV_STATUS, JSON.stringify(prev));
    else await platform.fs.rm(PREV_STATUS).catch(() => {});
  } else if (wasOurs) await platform.fs.rm(PREV_STATUS).catch(() => {});
  await store.config.update((c) => {
    c.integration.prevStatus = on ? prev : wasOurs ? null : had;
  });
  await writeClaudeSettings(text, obj);
}

export const integrated = (): boolean => integ().hooks && integ().usage;

/** Hooks and statusLine go together. */
export async function setIntegration(on: boolean): Promise<void> {
  await setHooks(on);
  await setUsage(on);
  await store.config.update((c) => {
    c.integration.hooks = on;
    c.integration.usage = on;
    c.integration.offered = true;
  });
  if (on) void platform.hooksReset().catch(() => {});
  renderUsage();
  paintOffer();
}

/** The first time it is offered on the welcome screen (once). */
export function paintOffer(): void {
  byId('woffer').hidden = integrated() || integ().offered;
}

/* ---------- events ---------- */

// biome-ignore lint/suspicious/noExplicitAny: reduced hook events from `brisa hook` (cli.rs).
function onHook(tag: string, ev: any): void {
  const tab = S.tabs.find((x) => x.tag === tag);
  if (!tab) return;
  tab.hookSeen = true;
  rememberSession(tab, ev.session_id);
  const away = tab !== S.active || !S.focused;
  const message = String(ev.message ?? '');
  switch (ev.hook_event_name) {
    case 'UserPromptSubmit':
      startTurn(tab);
      break;
    case 'SessionStart':
      return; // only its session_id matters (saved above)
    case 'Stop': {
      tab.busy = false;
      tab.turn = false;
      tab.status = away ? 'ready' : '';
      // The start of the last answer, to know what it did without switching tabs.
      const said = String(ev.last_assistant_message ?? '')
        .replace(/[`*_#>|]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (away)
        notify(
          tab,
          t('common.claudeDone') + (said ? `: ${said.length > 140 ? `${said.slice(0, 140)}…` : said}` : ''),
        );
      if (tab === S.active) gitSoon();
      break;
    }
    case 'PostToolUse': {
      const fp = ev.tool_input?.file_path ?? ev.tool_input?.notebook_path;
      if (!fp) return;
      const abs = isAbsolute(fp) ? fp : `${ev.cwd || tab.lastCwd || tab.cwd}/${fp}`;
      tab.touched.add(normP(abs, S.plat));
      if (tab === S.active) renderFiles();
      return;
    }
    case 'Notification': {
      if (/waiting for your input/i.test(message)) return;
      tab.busy = false;
      tab.turn = false;
      const tool = message.match(/permission to use (.+)$/i)?.[1];
      if (away) {
        tab.status = 'ask';
        notify(
          tab,
          tool ? t('integration.claudeAsksPermissionUse', { tool }) : t('common.claudeNeedsAnswer'),
        );
      }
      break;
    }
  }
  renderTabs();
}

function onStatus({ tag, json, mtime }: { tag: string; json: string; mtime: number }): void {
  const tab: Tab | undefined = S.tabs.find((x) => x.tag === tag);
  if (!tab) return;
  try {
    tab.usage = JSON.parse(json);
    tab.usageAt = mtime;
  } catch {
    return;
  }
  rememberSession(tab, tab.usage?.session_id);
  if (tab === S.active) renderUsage();
  watchLimits();
}

/** On start: ~/.claude/settings.json is read once. Is the integration there? Does it point to this
 *  executable? (If Brisa moved or was updated, or comes from the old sh + sed version, it is rewritten.) */
export async function initIntegration(): Promise<void> {
  platform.on('hook', (lines) => {
    for (const [tag, ev] of lines) {
      try {
        onHook(tag, JSON.parse(ev));
      } catch {}
    }
  });
  platform.on('status', onStatus);
  byId('wofferyes').onclick = async () => {
    try {
      await setIntegration(true);
      toast(t('common.integrationClaudeSessionsAre'));
    } catch (e) {
      toast(String((e as { message?: unknown })?.message ?? e), 'error');
    }
  };
  byId('wofferno').onclick = () => {
    saveConfig((c) => {
      c.integration.offered = true;
    });
    paintOffer();
  };
  if (!platform.isApp) return paintOffer();
  const { obj } = await readClaudeSettings().catch(() => ({ obj: {} as Settings }));
  const hooks = hooksIn(obj);
  const usage = isOurStatus(obj.statusLine);
  await store.config
    .update((c) => {
      c.integration.hooks = hooks;
      c.integration.usage = usage;
    })
    .catch(() => {});
  if (hooks && !hooksCurrent(obj, S.exe)) await setHooks(true).catch(() => {});
  if (usage && obj.statusLine?.command !== exeCmd(S.exe, 'status')) await setUsage(true).catch(() => {});
  if (hooks) void platform.hooksReset().catch(() => {});
  paintOffer();
}
