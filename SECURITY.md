# Security

## Reporting a vulnerability

Please do not open a public issue. Use **GitHub → Security → Report a vulnerability** (private
security advisories) on this repository. Include the version, the operating system and the
steps to reproduce. You will get an answer within a week.

## Security model

The app is a local desktop program; the webview is treated as less trusted than the Rust side, so
a bug in the UI (or injected content) is contained:

- **Content Security Policy** (`src-tauri/tauri.conf.json`): scripts only from the bundle, no
  plugins, frames, `<base>` or form submissions; network only to the IPC.
- **Escaped markup**: all HTML is built with the `html` tagged template, which escapes every
  interpolation (`src/ui/html.ts`).
- **Capabilities** (`src-tauri/capabilities/default.json`): the webview only gets the plugin
  permissions it uses, with narrow scopes (the folders it may reveal).
- **Paths with guard rails**: Brisa is a developer terminal, so its explorer, viewer, git and
  terminals work on paths the UI passes (`src-tauri/src/fsops.rs`, `proc.rs`, `pty.rs`). Recursive
  deletes never reach the home folder or a drive root; "open with its program" only applies to
  types that cannot execute anything (others are revealed in their folder); links only open
  http(s); writes are atomic. Config import and export use dialogs opened in Rust
  (`src-tauri/src/files.rs`). See docs/decisions.md.
- **Whitelisted storage**: Brisa's own state is two named JSON documents in the app data folder
  (`ALLOWED` in `src-tauri/src/storage.rs`).
- **Untrusted text stays text**: terminal output, file contents and Claude's reviews are rendered
  as text, through highlight.js (which escapes) or, for markdown, sanitised by DOMPurify.
- **Claude Code integration**: the hooks and statusLine Brisa adds run its own executable and only
  act inside Brisa's tabs (`BRISA_TAB`); `~/.claude/settings.json` is backed up first and is never
  rewritten if it is not plain JSON.
- **Signed updates**: the updater only installs packages signed with the project's key
  (`plugins.updater.pubkey`). The signing key lives in a protected `release` environment that
  only `v*` tags can use; see `docs/release.md`.
- **Supply chain**: lockfiles are committed, CI runs `npm audit` and `cargo audit` weekly, and
  GitHub Actions are pinned to commit SHAs and updated by Dependabot.
