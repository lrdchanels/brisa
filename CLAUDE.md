# CLAUDE.md

Guidance for AI coding agents (Claude Code, Codex, Cursor…) and humans working in this repository.
`AGENTS.md` points here.

Brisa is a lightweight desktop terminal for working with Claude Code, for Windows, macOS and
Linux: **Tauri 2** (Rust backend) + **TypeScript** (strict, no framework) bundled by **Vite**. It
is built on the team's Tauri template, so the structure and rules match the other apps. The UI is
plain DOM rendered with a safe `html` tagged template; state lives in JSON documents in the app
data folder; everything the UI needs from the system goes through one platform layer that also
has a browser implementation (an in-memory demo project, an echo terminal, canned git), so the
whole UI runs and is tested in a normal browser.

## Commands

```sh
npm install
npm run tauri dev        # the app (Vite on :1420 + Rust rebuild on change)
npm run dev              # UI only, in a browser: demo project, echo terminal, no native APIs
npm run check            # EVERYTHING CI runs; must pass before you finish a task
npm run check:js         # typecheck + biome + i18n + build + vitest + playwright
npm run check:rs         # rustfmt --check + clippy -D warnings + cargo test
npm run format           # biome --write (format + organise imports + safe fixes)
npm test                 # unit tests; one: npx vitest run -t "porcelain"
npm run e2e              # E2E in Chromium on :14290; debug: npx playwright test --ui
npm run test:rs          # Rust tests; one: cargo test --manifest-path src-tauri/Cargo.toml <name>
npm run release -- 0.2.0 # release PR with auto-merge; once merged: npm run release -- 0.2.0 --tag
```

First `npm run e2e` on a machine: `npx playwright install chromium`.

## Architecture

```
src/
  main.ts            entry: CSS, then start()
  app.ts             start-up, commands, macOS menu, resizable panels, window events, updates
  keys.ts            keyboard: Ctrl+Shift+<key> (⌘<key> on macOS) → command ids
  commands.ts        command registry: id → run()
  state.ts           runtime state shared by the views: tabs, active tab, OS facts; config helpers
  app.config.ts      app identity (id, name, repo)
  platform/          THE ONLY DOOR TO THE SYSTEM
    types.ts         Platform interface + STORE_KEYS
    native.ts        Tauri: invoke() + plugins (the only file importing @tauri-apps/*)
    browser.ts       demo files in memory, echo pty, canned git, localStorage
    index.ts         export const platform = isTauri ? native : browser
  store/
    doc.ts           Doc<T>: persisted JSON with defaults, versioned migrations, merge of new fields
    index.ts         config (preferences, integration, remembered UI) + sessions (open tabs),
                     backup/restore, one-off import of Brisa 1.0.0's localStorage
  i18n/              t(key, vars); es.ts is the source of keys, en.ts must match (type-checked)
  ui/
    html.ts          html`` (escapes), raw(), el(), $()
    shell.ts         the window's static markup (bar, panels, dialogs), painted once
    icons.ts         stroke icons (the only raw() markup)
    libs.ts          xterm + fonts; highlight.js/marked/DOMPurify loaded lazily
    toast.ts, crash.ts
  lib/               pure helpers, no DOM, unit-tested: paths, git (porcelain v2, worktrees,
                     branch names), claude-settings (hooks/statusLine transforms), project
                     (scripts, commands), links (paths in terminal output), highlight, usage,
                     prompts (for `claude -p`), icons, errors, pack
  views/             one module per area of the window; each exports init*() and render functions
    terminal.ts      tabs' lifecycle: launch (xterm + pty), select, close, working/done, sessions
    tabs.ts          the tab strip: paint, marquee, rename, drag, colours, context menu
    git.ts           git panel + branch pill, commit & push, branches, history
    tasks.ts         parallel tasks (worktrees) and Claude reviews
    viewer.ts        diffs/files/reviews in tabs, highlighting, markdown, search, drop zone
    explorer.ts      file tree with git state and icons
    links.ts         attachments, clickable paths in terminals, image preview, right click
    dock.ts          chips (slash commands, your commands, scripts, voice) and usage meters
    palette.ts, launcher.ts, settings.ts, find.ts, project.ts, notify.ts (+ tray)
    integration.ts   Claude Code hooks/statusLine in ~/.claude/settings.json and their events
  styles/            tokens.css (palette, terminal colours, accents), base.css (shell), components.css
src-tauri/src/
  main.rs            `brisa hook|status` dispatch, env cleanup, plugins, generate_handler!, exit cleanup
  cli.rs             `brisa hook` / `brisa status`: run by Claude Code, write to ~/.brisa
  pty.rs             terminals (portable-pty), output batched over a Channel as raw bytes
  proc.rs            short processes (git…), `claude -p` streaming, killing process trees, PATH fix
  watch.rs           notify: hook events, statusLine snapshots, viewer file, project folder
  fsops.rs           file commands on any path (explorer, viewer, ~/.claude) with guard rails
  paths.rs           ~ expansion, ~/.brisa, path normalisation
  tray.rs            tray icon and menu
  storage.rs         JSON documents in app_data_dir, whitelist ALLOWED, atomic + serialised writes
  files.rs           dialogs opened in Rust: pick_files, open_text, save_as (config export/import)
  error.rs           AppError → { kind, message } for the frontend
src-tauri/shell/     per-shell start-up scripts (bash, zsh, PowerShell) that report the cwd (OSC 7)
test/                vitest + happy-dom (lib, ui, i18n, store, storage-key sync)
e2e/                 Playwright against the browser build
```

**Data flow.** `start()` loads the documents → paints the shell (`ui/shell.ts`) → each view's
`init*()` wires its part → the integration is checked → saved tabs are restored. State that is
not persisted lives in `S` (`state.ts`) and in each view's module object (`G` in git.ts, `FX` in
explorer.ts, `V` in viewer.ts). Views repaint their part explicitly (`renderGit()`, `renderTabs()`,
`renderFiles()`…), comparing a signature first so frequent calls are cheap. Settings and
remembered UI are saved with `saveConfig((c) => …)`; open tabs with `saveSession()`.

**Claude Code integration** (spans `views/integration.ts`, `cli.rs`, `watch.rs`): Brisa optionally
writes hooks and a statusLine into `~/.claude/settings.json` (backup at `settings.json.brisa-bak`)
that run Brisa's own executable. Those subcommands only act when `BRISA_TAB` is set (Brisa sets it
per tab), reduce the JSON from stdin and write it under `~/.brisa` (`events.tsv`,
`status/<tab>.json`); `watch.rs` picks up the changes and emits `brisa://hook` / `brisa://status`.
Without the integration, the UI infers Claude's state from the terminal screen. `main()` strips
inherited Claude Code session variables (`INHERITED_SESSION_VARS`) so tabs are not sub-sessions.

**Single instance.** Launching `brisa <folder>` again forwards the folder to the running app
(`brisa://open`); on macOS "Open with" arrives via `RunEvent::Opened` and waits in `StartupDir`
until the UI asks for it.

**Commands and keys.** Actions reachable from several places (keys, macOS menu, palette, buttons
with `data-action`) are registered once in `app.ts` with `registerCommand`; `keys.ts` maps
Ctrl+Shift+<key> (⌘<key>) to their ids. Plain Ctrl belongs to the terminal.

## Rules (do not break these)

1. **System access only through `platform`.** Never import `@tauri-apps/*` or call `invoke`
   outside `src/platform/native.ts`. A new capability = method in `types.ts` + `native.ts` +
   `browser.ts` (+ a Rust command or plugin permission).
2. **All UI text through `t()`.** Add the key to `src/i18n/es.ts` and `en.ts` (the type checker
   fails if a locale is missing a key; `npm run i18n` fails on unused keys). Copy is plain sentences,
   sentence case, no all-caps. Spanish is the default language. Prompts sent to `claude -p` are not
   UI copy: they live in `lib/prompts.ts`, per language.
3. **All markup through `html```.** It escapes interpolations. `raw()` only for constants you wrote
   (icons in `ui/icons.ts`). The two exceptions are explicit and commented in `views/viewer.ts`:
   highlight.js output (it escapes the code) and markdown sanitised by DOMPurify.
4. **File paths from the UI only reach `fsops.rs`, `proc.rs` and `pty.rs`,** which keep their guard
   rails (no recursive delete of home or a drive root, open-with-program only for safe types,
   http(s) only for links). See docs/decisions.md.
5. **Persisted shape changes need a migration**: bump `version` in the `Doc` and add
   `migrations[oldVersion]`. Adding a field with a default needs nothing.
6. **Every Rust command** returns `error::Result<T>`, is listed in `generate_handler!` in `main.rs`,
   and is covered by a `#[cfg(test)]` test for its pure logic.
7. **Plugin APIs called from TS need a permission** in `src-tauri/capabilities/default.json`.
   Own commands do not. Keep scopes narrow and never add a key to `ALLOWED` "just in case".
8. Keep `npm run check` green. Don't disable lint rules or add `// @ts-ignore` to get there.
9. **Colours only from CSS variables in `styles/tokens.css`**; TypeScript reads them with
   `getComputedStyle` (terminal theme, accent presets, tab colours). Keep the design: dark only,
   the near-black layers, translucent borders and one accent.
10. **Keep it cross-platform**: Windows, macOS and Linux all run CI; `#[cfg(windows)]` /
    `#[cfg(unix)]` branches are common in Rust.

## Recipes

Step-by-step guides in [docs/recipes.md](docs/recipes.md): add a command, a Rust command, a stored
document, a setting, a plugin, a locale, a panel. Design decisions in
[docs/decisions.md](docs/decisions.md); releases and signing in [docs/release.md](docs/release.md).
Claude Code skills in `.claude/skills/` automate the common ones.
Security model and how to report a vulnerability: [SECURITY.md](SECURITY.md). CI also runs
`npm audit` and `cargo audit` (`.github/workflows/audit.yml`); workflow actions are pinned to
commit SHAs (Dependabot bumps them).

## Verifying UI changes

`npm run dev` and open http://localhost:1420 — or write/extend a Playwright test in `e2e/` and run
`npm run e2e`. In DevTools, `window.__app` exposes `{ S, store, platform, runCommand }` in dev.
Native-only behaviour (real terminals, git, `claude -p`, hooks, tray, notifications, updater)
needs `npm run tauri dev`.

## Conventions

- Code, comments, commits and docs in English; UI copy through i18n (Spanish default). The README
  is bilingual (Spanish first).
- Small modules with a header comment saying what they are for. Prefer pure functions in `lib/`
  with unit tests; keep DOM code in `ui/` and `views/`.
- Biome formats (2 spaces, single quotes, 110 columns); rustfmt for Rust.
- Version lives in `package.json` (read by tauri.conf.json) and `src-tauri/Cargo.toml`: use
  `npm run release`.
