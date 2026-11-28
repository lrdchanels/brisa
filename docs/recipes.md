# Recipes

Step-by-step changes, each ending with `npm run check`. File paths are relative to the repo root.

## Add a command (key + palette + menu)

1. Register it once in `registerCommands()` in `src/app.ts`:
   `cmd('tab.rename', () => S.active && rename(S.active))`.
2. A key: add it to `KEYMAP` in `src/keys.ts` (`r: 'tab.rename'` means Ctrl+Shift+R / ⌘R) and to
   `ACCELERATORS` if it also goes in the macOS menu.
3. The palette: add an entry in `palItems()` in `src/views/palette.ts`.
4. A button anywhere: `html`<button data-action="tab.rename">${t('…')}</button>``.

## Add a panel or a part of the window

1. Add its static markup to `paintShell()` in `src/ui/shell.ts`, with ids the CSS and the view use.
2. Create `src/views/<name>.ts` with a header comment, an `init<Name>()` that wires listeners and
   a `render<Name>()` that repaints from state (compare a signature first if it is called often).
3. Call `init<Name>()` from `start()` in `src/app.ts`, after `paintShell()`.
4. Styles go in `src/styles/components.css`, using only variables from `tokens.css`.
5. Pure logic (parsing, formatting) goes in `src/lib/` with tests in `test/lib.test.ts`.
6. Add an E2E test in `e2e/` against the browser demo (`src/platform/browser.ts`; extend its demo
   files or canned git output if the panel needs them).

## Add a Rust command

1. Write it in a module under `src-tauri/src/` returning `crate::error::Result<T>`:

   ```rust
   #[tauri::command]
   pub fn word_count(text: String) -> Result<usize> {
       Ok(text.split_whitespace().count())
   }
   ```

   Put the logic in a plain function and unit-test it in `#[cfg(test)] mod tests`. Blocking work
   (disk, processes) goes through `fsops::bg` or `spawn_blocking`, never on the async runtime.
2. List it in `generate_handler![…]` in `src-tauri/src/main.rs`.
3. Add the method to `Platform` in `src/platform/types.ts`, implement it in `native.ts`
   (`invoke('word_count', { text })`; argument names are camelCase in TS, snake_case in Rust)
   and in `browser.ts` (a deterministic fake).
4. Use it from the UI as `platform.wordCount(text)`.

Events from Rust: `app.emit("brisa://<name>", payload)` and add `<name>` to `PlatformEvents` in
`types.ts`; listen with `platform.on('<name>', …)`.

## Store a new document

1. Add the key to `STORE_KEYS` in `src/platform/types.ts` and to `ALLOWED` in
   `src-tauri/src/storage.rs` (the `storage keys` unit test fails until both match).
2. In `src/store/index.ts`: `export const notes = new Doc<Notes>({ key: 'notes', version: 1, defaults: () => ({ list: [] }) })`
   and add it to `DOCS` and to the `store` object.
3. Read `store.notes.value`; write with `await store.notes.update((n) => { n.list.push(x); })`.

Changing the shape later: bump `version` to 2 and add `migrations: { 1: (old) => newShape }`.
Test the migration in `test/store.test.ts`.

## Add a setting or something the UI remembers

1. Add the field with its default to `Config['preferences']` (or `ui` for remembered state) in
   `src/store/index.ts`, and check it in `validate`. Existing users get the default automatically.
2. Settings dialog: add the control to `paintShell()` (`#set`), fill it in `openSettings()` and
   save it in `initSettings()` with `saveConfig((c) => { c.preferences.x = v; })` in
   `src/views/settings.ts`.
3. Read it anywhere with `prefs().x` / `ui().x` from `src/state.ts`.

## Add a Tauri plugin

1. `npm i @tauri-apps/plugin-<name>` and `cargo add tauri-plugin-<name> --manifest-path src-tauri/Cargo.toml`.
2. Register it in `main.rs`: `.plugin(tauri_plugin_<name>::init())`.
3. Add its permissions to `src-tauri/capabilities/default.json` (least privilege: specific
   `allow-*` entries rather than `<name>:default` when you can).
4. Wrap it in `src/platform/` (types + native + browser fallback).

## Add a language

1. Copy `src/i18n/en.ts` to `src/i18n/fr.ts`, translate, type it as `Messages`.
2. Register it in `DICTIONARIES` and `LOCALE_NAMES` in `src/i18n/index.ts`.
3. Add the language's version of each prompt in `src/lib/prompts.ts` (they fall back to Spanish).

## Change the look

Palette, terminal colours, accent presets and tab colours are variables in
`src/styles/tokens.css`. TypeScript reads them with `getComputedStyle`, so changing a value there
is enough. App icon: put a square SVG in `src-tauri/icons/icon.svg` and run `npm run icons`.
