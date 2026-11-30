// Notes panel: a scratch pad per tab, on the right of the terminal. Each tab keeps its own text,
// saved with the open tabs and, once the integration reports the tab's Claude Code conversation,
// also under that conversation (`notes` document): closing the tab does not lose it, and resuming
// the conversation brings it back. The buttons paste from the clipboard at the
// cursor, copy the selection (or everything), type it into the terminal without Enter, and clear.

import { t } from '../i18n';
import { insertAt, noteOnNewSession, putNote, selectedOrAll } from '../lib/notes';
import { byId, S, saveConfig, type Tab, ui } from '../state';
import { store } from '../store';
import { toast } from '../ui/toast';
import { saveSession } from './terminal';

const N = { open: false, clearAsk: 0 as ReturnType<typeof setTimeout> | 0 };

const box = () => byId<HTMLTextAreaElement>('ntext');

/** Stores a tab's note under its conversation (when known). */
function storeNote(tab: Tab): void {
  const id = tab.sessionId;
  if (!id || tab.mode === 'shell') return;
  if ((store.notes.value.bySession[id]?.text ?? '') === tab.notes) return;
  void store.notes
    .update((d) => {
      d.bySession = putNote(d.bySession, id, tab.notes, Date.now());
    })
    .catch(() => {});
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pending: Tab | null = null;
/** Typing saves shortly after, not on every key. */
function saveSoon(): void {
  if (saveTimer) clearTimeout(saveTimer);
  pending = S.active;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveSession();
    if (pending) storeNote(pending);
    pending = null;
  }, 400);
}

/** The note a tab opens with: the one saved for its conversation, else the one saved with the tab. */
export const initialNote = (sessionId: string | null | undefined, fallback = ''): string =>
  (sessionId && store.notes.value.bySession[sessionId]?.text) || fallback;

/** The tab has just learnt its conversation: its saved note comes back, or the tab's goes in. */
export function notesForSession(tab: Tab): void {
  if (!tab.sessionId || tab.mode === 'shell') return;
  const r = noteOnNewSession(tab.notes, store.notes.value.bySession[tab.sessionId]);
  if (r.text !== tab.notes) {
    tab.notes = r.text;
    saveSession();
  }
  if (r.save) storeNote(tab);
  if (tab === S.active) renderNotes();
}

/** Shows the panel (or not) and the active tab's note. */
export function renderNotes(): void {
  const panel = byId('notes');
  panel.hidden = !N.open || !S.active;
  byId('notesbtn').classList.toggle('on', N.open);
  const text = S.active?.notes ?? '';
  if (box().value !== text) box().value = text;
  resetClear();
}

export const notesOpen = (): boolean => N.open;

export function toggleNotes(on = !N.open): void {
  N.open = on;
  saveConfig((c) => {
    c.ui.notesOpen = on;
  });
  renderNotes();
  if (on && S.active) box().focus();
}

function setText(value: string, caret?: number): void {
  const b = box();
  b.value = value;
  if (caret != null) b.setSelectionRange(caret, caret);
  if (S.active) S.active.notes = value;
  saveSoon();
}

async function paste(): Promise<void> {
  const text = await navigator.clipboard.readText().catch(() => '');
  if (!text) return;
  const b = box();
  const r = insertAt(b.value, b.selectionStart, b.selectionEnd, text);
  setText(r.value, r.caret);
  b.focus();
}

async function copy(): Promise<void> {
  const b = box();
  const text = selectedOrAll(b.value, b.selectionStart, b.selectionEnd);
  if (!text) return;
  await navigator.clipboard
    .writeText(text)
    .then(() => toast(t('notes.copied')))
    .catch(() => toast(t('notes.couldntCopy'), 'error'));
}

/** Into the terminal as a paste (bracketed when the program asks for it), without Enter. */
function sendToTerminal(): void {
  const tab = S.active;
  const b = box();
  const text = selectedOrAll(b.value, b.selectionStart, b.selectionEnd);
  if (!tab || tab.dead || !text.trim()) return;
  tab.term.paste(text);
  tab.term.focus();
}

function resetClear(): void {
  if (N.clearAsk) clearTimeout(N.clearAsk);
  N.clearAsk = 0;
  const b = byId('nclear');
  b.textContent = t('notes.clear');
  b.classList.remove('warn');
}

/** Clearing asks once: a second click within 3 s empties the note. */
function clear(): void {
  if (!box().value) return;
  if (!N.clearAsk) {
    const b = byId('nclear');
    b.textContent = t('notes.clearConfirm');
    b.classList.add('warn');
    N.clearAsk = setTimeout(resetClear, 3000);
    return;
  }
  resetClear();
  setText('', 0);
  box().focus();
}

export function initNotes(): void {
  N.open = ui().notesOpen;
  box().addEventListener('input', () => {
    if (S.active) S.active.notes = box().value;
    saveSoon();
  });
  byId('notesbtn').onclick = () => toggleNotes();
  byId('nclose').onclick = () => toggleNotes(false);
  byId('npaste').onclick = () => void paste();
  byId('ncopy').onclick = () => void copy();
  byId('nsend').onclick = sendToTerminal;
  byId('nclear').onclick = clear;
  renderNotes();
}
