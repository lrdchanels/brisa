// Text helpers for the notes panel: what a button acts on and how pasted text goes in.

/** The selected text, or all of it when nothing is selected. */
export function selectedOrAll(value: string, start: number, end: number): string {
  return start !== end ? value.slice(Math.min(start, end), Math.max(start, end)) : value;
}

/** `text` replaces the selection (or goes in at the caret) → the new value and where the caret ends. */
export function insertAt(
  value: string,
  start: number,
  end: number,
  text: string,
): { value: string; caret: number } {
  const a = Math.max(0, Math.min(start, end, value.length));
  const b = Math.min(value.length, Math.max(start, end));
  return { value: value.slice(0, a) + text + value.slice(b), caret: a + text.length };
}

export interface StoredNote {
  text: string;
  /** When it was last written (ms). */
  at: number;
}

const KEEP = 200;
const MAX_AGE = 180 * 864e5;

/** Saves (or, when empty, removes) a conversation's note; keeps the most recent ones only. */
export function putNote(
  map: Record<string, StoredNote>,
  id: string,
  text: string,
  now: number,
): Record<string, StoredNote> {
  const out = { ...map };
  if (text.trim()) out[id] = { text, at: now };
  else delete out[id];
  const fresh = Object.entries(out)
    .filter(([, n]) => now - n.at <= MAX_AGE)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, KEEP);
  return Object.fromEntries(fresh);
}

/** When a tab learns its conversation: the note saved for it wins; otherwise the tab keeps its own
 *  text (`save`: it should be stored under that conversation). */
export function noteOnNewSession(
  tabText: string,
  stored: StoredNote | undefined,
): { text: string; save: boolean } {
  if (stored?.text) return { text: stored.text, save: false };
  return { text: tabText, save: !!tabText.trim() };
}
