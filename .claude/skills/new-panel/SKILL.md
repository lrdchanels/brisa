---
name: new-panel
description: Add a new part of Brisa's window (a panel, a dialog, a section of the dock) with its markup, view module, translations, styles and an E2E test. Use when the user asks for a new panel, screen, dialog or section.
---

# Add a panel

Brisa has one window with areas side by side (no router). Ask for (or infer) a short name and
where it goes (left or right of the terminal, a dialog, the dock).

1. Markup: add it to `paintShell()` in `src/ui/shell.ts`, with ids (CSS and the view use them) and
   every string through `t()`.
2. Create `src/views/<name>.ts` with a header comment, `init<Name>()` (listeners) and
   `render<Name>()` (repaint from state; compare a signature first if it is called often). Build
   markup with `html``…``, never by concatenation. Read and save settings with `prefs()` / `ui()` /
   `saveConfig()` from `src/state.ts`.
3. Call `init<Name>()` from `start()` in `src/app.ts`. A key or a palette entry: register a command
   (`registerCommands()` in `app.ts`, `KEYMAP` in `src/keys.ts`, `palItems()` in
   `src/views/palette.ts`).
4. Add every string to `src/i18n/es.ts` and `src/i18n/en.ts` under `<name>.*` keys. Spanish copy:
   plain sentences, sentence case.
5. Styles: in `src/styles/components.css` under a comment with the panel name, using only
   variables from `tokens.css` (add new colours there). Keep Brisa's look: near-black layers,
   translucent borders, one accent.
6. Pure logic goes in `src/lib/` with tests in `test/lib.test.ts`.
7. Add an E2E test in `e2e/` against the browser demo (`src/platform/browser.ts`).
8. Run `npm run check` and fix everything it reports.
