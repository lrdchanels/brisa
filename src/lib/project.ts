// What a project offers to run: its scripts (npm, deno, composer, artisan, make, just) and Claude
// Code's commands and skills. Pure parsers over file contents; reading the files is in views/project.ts.

export interface Script {
  name: string;
  cmd: string;
}

export interface ProjectFiles {
  packageJson: unknown;
  /** Lock files present: pnpm-lock.yaml, yarn.lock, bun.lockb/bun.lock. */
  locks: { pnpm: boolean; yarn: boolean; bun: boolean };
  denoJson: unknown;
  composerJson: unknown;
  artisan: boolean;
  makefile: string | null;
  justfile: string | null;
}

const keysOf = (o: unknown, field: string): string[] => {
  const v = (o as Record<string, unknown> | null)?.[field];
  return v && typeof v === 'object' ? Object.keys(v) : [];
};

/** Makefile targets / justfile recipes: "name:" at the start of a line, no variables or patterns. */
export const targets = (text: string | null, re: RegExp): string[] =>
  [...new Set([...(text ?? '').matchAll(re)].map((m) => m[1] ?? ''))].filter((n) => n && !n.startsWith('.'));

export function scriptsOf(f: ProjectFiles): Script[] {
  const out: Script[] = [];
  const add = (name: string, cmd: string) => out.push({ name, cmd });
  const pm = f.locks.pnpm ? 'pnpm' : f.locks.yarn ? 'yarn' : f.locks.bun ? 'bun' : 'npm';
  for (const n of keysOf(f.packageJson, 'scripts')) add(n, `${pm} run ${n}`);
  for (const n of keysOf(f.denoJson, 'tasks')) add(n, `deno task ${n}`);
  // pre-/post- scripts are composer's internal hooks, not tasks to run.
  for (const n of keysOf(f.composerJson, 'scripts').filter((n) => !/^(pre|post)-/.test(n)))
    add(n, `composer run ${n}`);
  if (f.artisan)
    for (const n of ['serve', 'migrate', 'test', 'route:list', 'optimize:clear']) add(n, `php artisan ${n}`);
  for (const n of targets(f.makefile, /^([A-Za-z0-9][\w.-]*)\s*:(?!=)/gm)) add(n, `make ${n}`);
  for (const n of targets(f.justfile, /^@?([A-Za-z_][\w-]*)[^\n:]*:(?!=)/gm)) add(n, `just ${n}`);
  return out;
}

export interface CommandInfo {
  desc: string;
  /** Takes arguments: typed without sending, so you can add them. */
  args: boolean;
  /** The front matter's `name:`, if any. */
  name: string;
}

/** Description and arguments of a command (.md) or skill (SKILL.md) from its text. */
export function commandInfo(text: string): CommandInfo {
  const fm = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  const desc =
    fm.match(/^description:\s*(.+)$/m)?.[1]?.replace(/^["']|["']$/g, '') ||
    text
      .replace(/^---[\s\S]*?\n---/, '')
      .split('\n')
      .find((l) => l.trim())
      ?.replace(/^#+\s*/, '') ||
    '';
  return {
    desc: desc.slice(0, 140),
    args: /\$ARGUMENTS|\$1\b|^argument-hint:/m.test(text),
    name: fm.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? '',
  };
}

export interface ClaudeCommand extends CommandInfo {
  scope: 'project' | 'global';
}

/** The most used commands first, project before global, then by name. */
export function sortCommands(list: ClaudeCommand[], use: Record<string, number>): ClaudeCommand[] {
  const n = (c: ClaudeCommand) => use[c.name] ?? 0;
  return [...list].sort(
    (a, b) =>
      (a.scope === b.scope ? 0 : a.scope === 'project' ? -1 : 1) ||
      n(b) - n(a) ||
      a.name.localeCompare(b.name),
  );
}

/** The few most used ones, for the chips. */
export const topCommands = (list: ClaudeCommand[], use: Record<string, number>, max = 5): ClaudeCommand[] =>
  list
    .filter((c) => (use[c.name] ?? 0) > 0)
    .sort((a, b) => (use[b.name] ?? 0) - (use[a.name] ?? 0))
    .slice(0, max);
