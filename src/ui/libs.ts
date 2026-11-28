// Third-party UI libraries. The terminal (xterm) and the fonts load at start; highlight.js,
// marked and DOMPurify only when the viewer first needs them, in a chunk of their own.

import '@xterm/xterm/css/xterm.css';

export { FitAddon } from '@xterm/addon-fit';
export { SearchAddon } from '@xterm/addon-search';
export { WebLinksAddon } from '@xterm/addon-web-links';
export { WebglAddon } from '@xterm/addon-webgl';
export { type IBufferLine, type ILink, Terminal } from '@xterm/xterm';

// Local fonts (the app works offline); only the Latin subset, which is what is used.
import '@fontsource/geist/latin-400.css';
import '@fontsource/geist/latin-500.css';
import '@fontsource/geist/latin-600.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/latin-700.css';
import '@fontsource/fira-code/latin-400.css';
import '@fontsource/fira-code/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-600.css';
import '@fontsource/source-code-pro/latin-400.css';
import '@fontsource/source-code-pro/latin-600.css';
import '@fontsource/cascadia-code/latin-400.css';
import '@fontsource/cascadia-code/latin-700.css';
import '@fontsource/commit-mono/latin-400.css';
import '@fontsource/commit-mono/latin-700.css';
import '@fontsource/geist-mono/latin-400.css';
import '@fontsource/geist-mono/latin-700.css';
import '@fontsource/inconsolata/latin-400.css';
import '@fontsource/inconsolata/latin-700.css';
import '@fontsource/roboto-mono/latin-400.css';
import '@fontsource/roboto-mono/latin-700.css';
import '@fontsource/ubuntu-mono/latin-400.css';
import '@fontsource/ubuntu-mono/latin-700.css';
import '@fontsource/victor-mono/latin-400.css';
import '@fontsource/victor-mono/latin-700.css';

export interface ViewerLibs {
  hljs: typeof import('highlight.js').default;
  marked: typeof import('marked').marked;
  DOMPurify: typeof import('dompurify').default;
}

// Common languages plus the ones Brisa's users asked for.
const EXTRA = [
  'apache',
  'dart',
  'dockerfile',
  'dos',
  'elixir',
  'gradle',
  'haskell',
  'latex',
  'nginx',
  'powershell',
  'properties',
  'scala',
  'twig',
] as const;

let viewer: Promise<ViewerLibs> | null = null;

/** If loading fails (rare: it is a local file) it is forgotten, so the next try loads again. */
export function viewerLibs(): Promise<ViewerLibs> {
  viewer ??= Promise.all([
    import('highlight.js/lib/common'),
    Promise.all([
      import('highlight.js/lib/languages/apache'),
      import('highlight.js/lib/languages/dart'),
      import('highlight.js/lib/languages/dockerfile'),
      import('highlight.js/lib/languages/dos'),
      import('highlight.js/lib/languages/elixir'),
      import('highlight.js/lib/languages/gradle'),
      import('highlight.js/lib/languages/haskell'),
      import('highlight.js/lib/languages/latex'),
      import('highlight.js/lib/languages/nginx'),
      import('highlight.js/lib/languages/powershell'),
      import('highlight.js/lib/languages/properties'),
      import('highlight.js/lib/languages/scala'),
      import('highlight.js/lib/languages/twig'),
    ]),
    import('marked'),
    import('dompurify'),
  ])
    .then(([common, langs, markedMod, purifyMod]) => {
      const hljs = common.default;
      EXTRA.forEach((n, i) => {
        const l = langs[i];
        if (l) hljs.registerLanguage(n, l.default);
      });
      return { hljs, marked: markedMod.marked, DOMPurify: purifyMod.default };
    })
    .catch((e) => {
      viewer = null;
      throw e;
    });
  return viewer;
}
