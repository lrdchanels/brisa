# AGENTS.md

Instructions for AI coding agents live in [CLAUDE.md](CLAUDE.md): read it first.

Short version:

- Run `npm run check` before finishing; it is exactly what CI runs.
- System access only through `src/platform/`; UI text only through `t()` (`src/i18n/`); markup
  only through `html``…`` (`src/ui/html.ts`); colours only from `src/styles/tokens.css`.
- Pure logic goes in `src/lib/` with unit tests; each area of the window is a module in `src/views/`.
- Step-by-step recipes: [docs/recipes.md](docs/recipes.md).
