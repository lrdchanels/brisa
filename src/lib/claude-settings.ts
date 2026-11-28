// The Claude Code integration as pure transforms of ~/.claude/settings.json. The hooks and the
// statusLine call Brisa's own executable (`brisa hook` / `brisa status`), which only acts inside
// Brisa's tabs (BRISA_TAB). Reading and writing the file happens in views/integration.ts.

/* biome-ignore-all lint/suspicious/noExplicitAny: settings.json is user-edited JSON of any shape. */
export type Settings = Record<string, any>;

/** Command for the hooks and statusLine. Forward slashes: Claude Code runs hooks with bash, also
 *  on Windows (Git Bash). */
export const exeCmd = (exe: string, sub: 'hook' | 'status'): string => `"${exe.replace(/\\/g, '/')}" ${sub}`;

/** Ours from this version (any path to brisa) and from the old artifact one (sh writing to .brisa/events.tsv). */
export const isOurCmd = (c: string, sub: 'hook' | 'status'): boolean =>
  /\.brisa\/(events\.tsv|status)/.test(c) || new RegExp(`brisa(\\.exe)?"?\\s+${sub}\\s*$`, 'i').test(c);

const isOurs = (h: any): boolean =>
  Array.isArray(h?.hooks) && h.hooks.some((x: any) => isOurCmd(String(x?.command ?? ''), 'hook'));

export const isOurStatus = (s: any): boolean => isOurCmd(String(s?.command ?? ''), 'status');

/** UserPromptSubmit/SessionStart: when Claude starts working, and in which conversation. */
export const HOOK_EVENTS = [
  'Notification',
  'Stop',
  'PostToolUse',
  'UserPromptSubmit',
  'SessionStart',
] as const;

/** Parses settings.json (with a BOM, possibly empty). Throws on JSON with comments. */
export function parseSettings(text: string): Settings {
  if (!text.trim()) return {};
  const v = JSON.parse(text.replace(/^﻿/, ''));
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {};
}

/** Adds (on) or removes our hooks, keeping everyone else's. Mutates and returns `obj`. */
export function applyHooks(obj: Settings, on: boolean, exe: string): Settings {
  obj.hooks ??= {};
  for (const ev of HOOK_EVENTS) {
    const list = (Array.isArray(obj.hooks[ev]) ? obj.hooks[ev] : []).filter((h: any) => !isOurs(h));
    // PostToolUse: only the tools that edit files (to mark in the explorer what Claude touched).
    if (on)
      list.push(
        ev === 'PostToolUse'
          ? {
              matcher: 'Edit|MultiEdit|Write|NotebookEdit',
              hooks: [{ type: 'command', command: exeCmd(exe, 'hook') }],
            }
          : { hooks: [{ type: 'command', command: exeCmd(exe, 'hook') }] },
      );
    if (list.length) obj.hooks[ev] = list;
    else delete obj.hooks[ev];
  }
  if (!Object.keys(obj.hooks).length) delete obj.hooks;
  return obj;
}

/** Installed (by any version of Brisa). */
export const hooksIn = (obj: Settings): boolean =>
  ['Notification', 'Stop'].every((ev) => (obj.hooks?.[ev] ?? []).some(isOurs));

/** Pointing at this executable, for every event. */
export const hooksCurrent = (obj: Settings, exe: string): boolean =>
  HOOK_EVENTS.every((ev) =>
    (obj.hooks?.[ev] ?? []).some((h: any) => h?.hooks?.some((x: any) => x?.command === exeCmd(exe, 'hook'))),
  );

/**
 * Sets (on) or removes our statusLine. A statusLine the user had is kept in `prev` and Brisa's
 * passes it the same input. Returns the new `prev` (null when there is none).
 */
export function applyStatusLine(
  obj: Settings,
  on: boolean,
  exe: string,
  prev: Settings | null,
): Settings | null {
  const cur = obj.statusLine;
  if (on) {
    const kept = cur && !isOurStatus(cur) ? cur : prev;
    obj.statusLine = { ...(kept ?? {}), type: 'command', command: exeCmd(exe, 'status') };
    return kept ?? null;
  }
  if (isOurStatus(cur)) {
    if (prev) obj.statusLine = prev;
    else delete obj.statusLine;
  }
  return null;
}
