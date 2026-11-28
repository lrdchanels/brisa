// What the active project offers: its scripts (each runs in its own shell tab next to the
// project) and Claude Code's commands and skills (.claude/commands/**/*.md and
// .claude/skills/*/SKILL.md, the project's and ~/.claude's; the project's win on a clash).

import { t } from '../i18n';
import { type ClaudeCommand, commandInfo, type Script, scriptsOf, sortCommands } from '../lib/project';
import { platform } from '../platform';
import { S, saveConfig, ui } from '../state';
import { toast } from '../ui/toast';
import { renderChips } from './dock';
import { repo } from './git';
import { launch, raw, send } from './terminal';

/* ---------- scripts ---------- */

const scriptCache: Record<string, { at: number; list: Promise<Script[]> }> = {};

/** Read at most once a minute, to see new scripts without restarting. */
export function loadScripts(root: string | undefined): Promise<Script[]> {
  if (!root) return Promise.resolve([]);
  const c = scriptCache[root];
  if (c && Date.now() - c.at < 60000) return c.list;
  const read = (f: string) => platform.fs.readText(`${root}/${f}`).catch(() => null);
  const has = (f: string) => platform.fs.exists(`${root}/${f}`).catch(() => false);
  const json = async (f: string): Promise<unknown> => {
    try {
      return JSON.parse((await read(f)) ?? 'null');
    } catch {
      return null;
    }
  };
  const list = (async () =>
    scriptsOf({
      packageJson: await json('package.json'),
      locks: {
        pnpm: await has('pnpm-lock.yaml'),
        yarn: await has('yarn.lock'),
        bun: (await has('bun.lockb')) || (await has('bun.lock')),
      },
      denoJson: (await json('deno.json')) ?? (await json('deno.jsonc')),
      composerJson: await json('composer.json'),
      artisan: await has('artisan'),
      makefile: await read('Makefile'),
      justfile: (await read('justfile')) ?? (await read('Justfile')),
    }))();
  scriptCache[root] = { at: Date.now(), list };
  return list;
}

/** Each script runs in its own shell tab next to the project, without taking the focus; if it has
 *  one open already it is rerun there (Ctrl+C first, for whatever still runs, like a `dev`). */
export function runScript(cmd: string, name: string): void {
  const root = repo()?.root || S.active?.lastCwd || S.active?.cwd;
  if (!root) return;
  const tab = S.tabs.find((x) => x.run === cmd && x.cwd === root && !x.dead && !x.closed);
  if (tab) {
    const p = tab.pty;
    if (!p) return; // still opening (double click)
    p.write('\x03')
      .then(() => setTimeout(() => void p.write(`${cmd}\r`).catch(() => {}), 150))
      .catch(() => {});
  } else void launch(root, 'shell', { run: cmd, name: `▶ ${name}`, near: root, background: true });
  toast(t('project.ownTab', { name }));
}

/* ---------- Claude Code commands and skills ---------- */

const cmdCache: Record<string, { at: number; list: Promise<ClaudeCommand[]> }> = {};

export function loadCommands(root: string | undefined, fresh = false): Promise<ClaudeCommand[]> {
  const key = root || '~';
  const c = cmdCache[key];
  if (!fresh && c && Date.now() - c.at < 30000) return c.list;
  const list = (async () => {
    const out: ClaudeCommand[] = [];
    const read = (p: string) =>
      platform.fs
        .readText(p)
        .then((tab) => tab.replace(/\r/g, ''))
        .catch(() => '');
    // Subfolders are namespaces: commands/frontend/foo.md is /frontend:foo.
    const walk = async (dir: string, scope: ClaudeCommand['scope'], prefix = ''): Promise<void> => {
      for (const e of await platform.fs.readdir(dir).catch(() => [])) {
        if (e.isDirectory) await walk(`${dir}/${e.name}`, scope, `${prefix}${e.name}:`);
        else if (e.name.endsWith('.md'))
          out.push({
            ...commandInfo(await read(`${dir}/${e.name}`)),
            name: prefix + e.name.slice(0, -3),
            scope,
          });
      }
    };
    const bases: [string | undefined, ClaudeCommand['scope']][] = [
      [root && `${root}/.claude`, 'project'],
      ['~/.claude', 'global'],
    ];
    for (const [b, scope] of bases) {
      if (!b) continue;
      await walk(`${b}/commands`, scope);
      for (const e of await platform.fs.readdir(`${b}/skills`).catch(() => [])) {
        const text = e.isDirectory ? await read(`${b}/skills/${e.name}/SKILL.md`) : '';
        if (text) {
          const i = commandInfo(text);
          out.push({ ...i, name: i.name || e.name, scope });
        }
      }
    }
    return out.filter((x, i) => out.findIndex((y) => y.name === x.name) === i);
  })();
  cmdCache[key] = { at: Date.now(), list };
  return list;
}

/** With arguments it is typed without sending, so you can add them. */
export function runClaudeCommand(c: ClaudeCommand): void {
  saveConfig((cfg) => {
    cfg.ui.cmdUse[c.name] = (cfg.ui.cmdUse[c.name] ?? 0) + 1;
  });
  if (c.args) raw(`/${c.name} `);
  else send(`/${c.name}`);
  renderChips();
}

export interface PaletteItem {
  group: string;
  label: string;
  hint: string;
  run: () => void;
}

export async function commandItems(): Promise<PaletteItem[]> {
  const list = await loadCommands(repo()?.root || S.active?.lastCwd, true);
  if (!list.length)
    return [
      {
        group: t('project.commands'),
        label: t('project.dontHaveAnyCommands'),
        hint: t('project.createThemClaudeCommands'),
        run: () => {},
      },
    ];
  return sortCommands(list, ui().cmdUse).map((c) => ({
    group: c.scope === 'project' ? t('project.project') : t('project.global'),
    label: `/${c.name}`,
    hint: c.desc,
    run: () => runClaudeCommand(c),
  }));
}
