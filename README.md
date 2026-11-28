# Brisa

Una terminal ligera hecha para trabajar con [Claude Code](https://claude.com/claude-code). Rápida y sencilla, como Warp pero solo con lo que se usa a diario.
*A lightweight terminal built for working with Claude Code — [English below](#english).*

- **Pestañas por proyecto** con un punto que avisa cuando Claude termina o te necesita, los minutos que lleva trabajando y confirmación antes de cerrar una pestaña ocupada. Los avisos del sistema te llevan a la pestaña que los ha enviado. Al cerrar una pestaña se cierran su shell y su Claude, pero no los programas con ventana propia que hayas abierto desde ella (`code .`, el explorador…).
- **Atajos a un clic**: /init, /clear, /model, /effort, /mcp, /config, /exit, tus comandos y skills más usados y los scripts del proyecto (npm, composer, make, just…).
- **Git integrado**: estado, diffs con resaltado, «Commit y push» en un paso (prepara todo si no hay nada preparado y, con el cuadro vacío, Claude escribe el mensaje), deshacer y corregir el último commit, ramas y revisión de código con Claude.
- **Tareas en paralelo**: un encargo → rama + worktree + Claude trabajando en él. Desde el panel ves su estado, la revisas y la **terminas** en un paso (commit, merge, push opcional y limpieza).
- **Terminal cómoda**: clic derecho para copiar (con selección) o pegar, `Ctrl+Shift+C/V`, y el panel de git y el explorador siguen tus `cd`.
- **Explorador y visor**: árbol con iconos y estado git, archivos editados por Claude marcados, visor con resaltado y markdown, búsqueda y `@` para mencionar archivos.
- **Uso de Claude**: contexto, límites de sesión y semana, y aviso cuando se reinician.
- Paleta (`Ctrl+Shift+K` / `⌘K`), dictado por voz, adjuntar imágenes pegando o soltando, rutas clicables en la terminal.

## Instalar

Descarga el instalador de tu sistema en [Releases](https://github.com/lrdchanels/brisa/releases/latest): `.exe`/`.msi` en Windows, `.dmg` en macOS, `.AppImage`/`.deb`/`.rpm` en Linux. La app se actualiza sola (Ajustes avisa cuando hay una versión nueva). Necesitas tener instalada la CLI de Claude Code (`claude`).

## Integración con Claude Code

Se ofrece la primera vez que abres Brisa y se activa o desactiva en **Ajustes → Integración con Claude Code**. Añade a `~/.claude/settings.json` (antes guarda una copia en `settings.json.brisa-bak`):

- **hooks**, para que Claude Code avise a Brisa cuando termina, cuando pide permiso y cuando edita un archivo;
- una **statusLine**, que pasa a Brisa el contexto, los límites de sesión y semana y la conversación de cada pestaña. Si ya tenías una, se sigue mostrando.

Los dos llaman al propio ejecutable (`brisa hook` / `brisa status`), que solo actúa en las sesiones abiertas desde Brisa (variable `BRISA_TAB`); fuera de Brisa no hacen nada. Si mueves o actualizas la app, Brisa corrige la ruta al arrancar. Sin la integración, Brisa deduce el estado de Claude leyendo la pantalla.

## Abrir una carpeta en Brisa

`brisa <carpeta>` abre una pestaña de Claude en esa carpeta y retoma su última conversación. Si Brisa ya está abierta, la pestaña se abre en esa misma ventana. Para usarlo desde la terminal, añade al PATH la carpeta donde está instalada (en Windows, `%LOCALAPPDATA%\Brisa`). También puedes asociarlo a «Abrir con» en el explorador de archivos.

Al volver a abrir Brisa, cada pestaña de Claude retoma su propia conversación (`claude --resume <id>`), no solo la última de la carpeta. Para eso hace falta la integración.

## Desarrollo

Requisitos: [los de Tauri 2](https://v2.tauri.app/start/prerequisites/) (Rust y, en Windows, las Build Tools de Visual Studio con «Desarrollo para el escritorio con C++») y Node 22+.

```sh
npm install
npm run tauri dev   # la app, con recarga del frontend
npm run dev         # solo la interfaz en el navegador: proyecto de demostración y terminal de eco
npm run check       # todo lo que pasa la CI: tipos, biome, traducciones, build, tests, E2E, rustfmt, clippy y tests de Rust
```

Está hecha sobre la plantilla común de apps Tauri ([tauri-template](https://github.com/lrdchanels/tauri-template)): TypeScript estricto sin framework, una capa de plataforma con versión de navegador, traducciones con claves y tests en cada nivel. La arquitectura y las reglas están en [CLAUDE.md](CLAUDE.md), los pasos para cambios habituales en [docs/recipes.md](docs/recipes.md) y cómo publicar una versión en [docs/release.md](docs/release.md).

---

## English

Brisa is a lightweight terminal for Claude Code: project tabs that tell you when Claude is done or needs you, one-click shortcuts, built-in git (with Claude-written commit messages and code review), parallel tasks in git worktrees, a file explorer and viewer, and Claude usage meters. The UI is available in Spanish and English (Settings → Language).

Download an installer from [Releases](https://github.com/lrdchanels/brisa/releases/latest); the Claude Code CLI (`claude`) must be installed. To build from source, install the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) and run `npm install && npm run tauri dev`. Architecture and conventions: [CLAUDE.md](CLAUDE.md).

## Licencia / License

MIT. Iconos del explorador: [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme) (MIT, ver `LICENSE-iconos-material.txt`).
