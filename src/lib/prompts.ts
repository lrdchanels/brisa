// Prompts Brisa sends to `claude -p`: commit messages and code reviews, in the interface language.
// They are instructions for Claude, not UI copy, so they live here and not in the dictionaries.

import type { Locale } from '../i18n';

const cut = (s: string, max: number) => s.slice(0, max);

export interface CommitInput {
  log: string;
  stat: string;
  diff: string;
  /** New untracked files (when nothing was staged, everything is committed). */
  news: string[];
}

export function commitPrompt(lang: Locale, x: CommitInput): string {
  const big = x.diff.length > 24000;
  if (lang === 'en')
    return `Write the commit message for these changes.
Match the language and style of the repository's recent commits (if they use Conventional Commits, use it). If there are no previous commits, write in English.
Format: a first line of at most 72 characters, in the imperative mood. If the changes deserve it, a blank line and 2 to 4 short bullets explaining why. Return only the message, without quotes or code blocks.

Recent commits:
${x.log.trim() || '(none)'}

Summary:
${x.stat.trim()}
${x.news.length ? `\nNew untracked files:\n${x.news.slice(0, 50).join('\n')}` : ''}

Diff${big ? ' (truncated)' : ''}:
${cut(x.diff, 24000)}`;
  return `Escribe el mensaje de commit para estos cambios.
Imita el idioma y el estilo de los commits recientes del repositorio (si usan Conventional Commits, úsalo). Si no hay commits previos, escribe en español.
Formato: una primera línea de 72 caracteres como máximo, en imperativo. Si los cambios lo merecen, una línea en blanco y 2 a 4 viñetas breves con el porqué. Devuelve solo el mensaje, sin comillas ni bloques de código.

Commits recientes:
${x.log.trim() || '(ninguno)'}

Resumen:
${x.stat.trim()}
${x.news.length ? `\nArchivos nuevos sin seguimiento:\n${x.news.slice(0, 50).join('\n')}` : ''}

Diff${big ? ' (recortado)' : ''}:
${cut(x.diff, 24000)}`;
}

/** Only the first line, for finishing a task in one step. */
export function taskCommitPrompt(lang: Locale, log: string, diff: string): string {
  if (lang === 'en')
    return `Write the first line of the commit message for these changes: at most 72 characters, imperative mood, matching the language and style of the recent commits (if they use Conventional Commits, use it). If there are no previous commits, write in English. Return only that line.

Recent commits:
${log.trim() || '(none)'}

Diff:
${cut(diff, 24000)}`;
  return `Escribe la primera línea del mensaje de commit para estos cambios: 72 caracteres como máximo, en imperativo, imitando el idioma y el estilo de los commits recientes (si usan Conventional Commits, úsalo). Si no hay commits previos, escribe en español. Devuelve solo esa línea.

Commits recientes:
${log.trim() || '(ninguno)'}

Diff:
${cut(diff, 24000)}`;
}

/** The review comes back as markdown with [path:line](#open=path:line) links the viewer opens. */
export function reviewPrompt(lang: Locale, diff: string, news: string[]): string {
  const big = diff.length > 60000;
  if (lang === 'en')
    return `Review these changes as a demanding but brief code reviewer. Point out only real problems: bugs, unhandled cases, leftover debug code, secrets or sensitive data, half-finished work and security risks. Do not comment on style or taste.
For each problem, one bullet that starts with a markdown link to the path and line of the new file, exactly like this: [path/file.ext:42](#open=path/file.ext:42), followed by one sentence. Group them under «## Important» and «## Minor». If you see no problems, say so in one line. Respond in English and do not repeat the diff.
${news.length ? `\nNew untracked files (not in the diff): ${news.join(', ')}\n` : ''}
Diff${big ? ' (truncated)' : ''}:
${cut(diff, 60000)}`;
  return `Revisa estos cambios como un revisor de código exigente pero breve. Señala solo problemas reales: bugs, casos no contemplados, código de depuración olvidado, secretos o datos sensibles, cosas a medias y riesgos de seguridad. No comentes estilo ni gustos.
Para cada problema, una viñeta que empiece por un enlace markdown con la ruta y la línea del archivo nuevo, exactamente así: [ruta/archivo.ext:42](#open=ruta/archivo.ext:42), seguido de una frase. Agrúpalos en «## Importante» y «## Menor». Si no ves problemas, dilo en una línea. Responde en español y no repitas el diff.
${news.length ? `\nArchivos nuevos sin seguimiento (no están en el diff): ${news.join(', ')}\n` : ''}
Diff${big ? ' (recortado)' : ''}:
${cut(diff, 60000)}`;
}

/** A review's text with the #open= links turned into plain "path:line", to send to Claude. */
export const reviewForClaude = (review: string): string =>
  review.replace(/\[([^\]]+)\]\(#open=[^)]*\)/g, '$1');

/** Claude sometimes wraps the answer in a code fence. */
export const unfence = (text: string): string =>
  text
    .trim()
    .replace(/^```\w*\n?|```$/g, '')
    .trim();
