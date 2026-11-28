# Design decisions

Short records of why Brisa is the way it is. Most come from the team's Tauri template; the ones
specific to Brisa say so. Change them deliberately.

## No UI framework

Plain TypeScript + DOM with an escaping `html` template. A framework adds build complexity,
dependency churn and a second mental model without much payoff. Each area of the window repaints
on explicit events and compares a signature first, so the frequent repaints a terminal needs (every
chunk of output touches its tab) stay cheap. Simple to reason about and easy for AI agents to edit
locally.

## One window, panels instead of routed views (Brisa)

The template routes between screens with a sidebar. Brisa is a terminal: the tabs, the explorer,
the viewer and the git panel live side by side in one window, so there is no router. Each area is a
module in `src/views/` with an `init*()` that wires it and render functions that repaint it; the
static markup is painted once by `ui/shell.ts`.

## One platform layer with a browser implementation

Everything that touches the system goes through `src/platform/`. The browser implementation is a
deterministic demo (in-memory project, echo terminal, canned git, a fixed `claude -p` answer), so
the UI runs in a plain browser (`npm run dev`), unit and E2E tests need no native build, agents can
verify UI changes with Playwright, and the Tauri surface is in one file.

## File commands on any path (Brisa)

The template never lets the webview handle paths: dialogs open in Rust and return contents. Brisa
is a developer terminal: its explorer and viewer browse whole projects, git and `claude -p` run in
any folder, and the Claude Code integration edits `~/.claude/settings.json`. So `fsops.rs`,
`proc.rs` and `pty.rs` take paths from the UI, with guard rails instead: a recursive delete never
reaches the home folder or a drive root, "open with its program" only applies to file types that
cannot execute anything (the rest are revealed in their folder), links only open http(s), writes
are atomic, and the strict CSP plus escaped markup keep injected content from running. Config
export and import still use the template's Rust dialogs (`files.rs`).

## Whitelisted storage, atomic writes

Brisa's own state is two named JSON documents (`config`, `sessions`), whitelisted in Rust and
written through a temp file + rename, so a crash never leaves half a file. Brisa 1.0.0 kept its
state in the webview's localStorage; it is imported once on the first start of this version.

## Versioned documents with defaults merge

Every document is `{ version, value }`. New fields get their defaults on load (deep merge);
reshapes go through numbered migrations. Exported configurations carry the version, so importing
an old one migrates it and one from a newer Brisa is refused instead of corrupting data. The
integration settings are never imported: they belong to the machine.

## Commands as the unit of user action

Keys, the macOS menu, the palette and buttons run the same registered command. Brisa's modifier is
Ctrl+Shift on Windows and Linux (plain Ctrl belongs to the terminal) and ⌘ on macOS, so `keys.ts`
maps keys to command ids instead of the template's `mod+key` shortcuts.

## A native menu only on macOS (Brisa)

The window has no decorations and draws its own title bar with the tabs. A native menu bar would add
a row on Windows and Linux, so the menu is only built on macOS, where it lives in the system bar.

## Terminal output as raw bytes, batched (Brisa)

Claude Code redraws a lot. Each pty has a reader thread and a batcher that groups output for ~4 ms
(or 64 KB) and sends raw bytes over a Tauri `Channel`; xterm decodes UTF-8. WebGL rendering is
kept for the last tabs seen, because Chromium drops the oldest contexts.

## Claude Code integration through Brisa's own executable (Brisa)

Hooks and the statusLine call `brisa hook` / `brisa status`, which exit at once, act only when
`BRISA_TAB` is set and write to `~/.brisa`; Rust watches those files and emits events. No server,
no ports, and outside Brisa they do nothing. A statusLine the user already had keeps working:
Brisa's passes it the same input and prints its output.

## Strict tooling as guard rails

`tsc --strict` with `noUncheckedIndexedAccess`, Biome, clippy `-D warnings`, i18n parity enforced
by types, a test that keeps TS and Rust storage keys in sync, and E2E tests in CI on three OSes.
For agents this turns most mistakes into fast, local, explicit failures.

## Updater on GitHub Releases

`tauri-plugin-updater` reads `latest.json` from the latest GitHub release; `release.yml` builds and
signs everything on a version tag and leaves a draft release to review. Settings shows the new
version with an "Install and restart" button.

## Raw bytes for picked files

`pick_files` returns a `tauri::ipc::Response` (an `ArrayBuffer` in the webview) with every file
packed as length-prefixed name + bytes (`pack()` in `files.rs`, `unpackFiles()` in `lib/pack.ts`).
Returning `Vec<u8>` through serde would send a JSON array of numbers: about four times larger and
slow to parse for files of a few megabytes.
