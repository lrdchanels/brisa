import { describe, expect, it } from 'vitest';
import {
  applyHooks,
  applyStatusLine,
  exeCmd,
  hooksCurrent,
  hooksIn,
  isOurCmd,
  parseSettings,
} from '../src/lib/claude-settings';
import { errorKind, errorMessage, toAppError } from '../src/lib/errors';
import {
  branchKind,
  branchName,
  fileMarks,
  folderMarks,
  LOCAL_FILE,
  parseLog,
  parseNameStatus,
  parseStatus,
  parseWorktrees,
  taskDir,
} from '../src/lib/git';
import { balanceLines, diffClass, highlightDiff, langOf } from '../src/lib/highlight';
import { iconName, linkable } from '../src/lib/icons';
import { attachedPieces, attachName, pathsIn } from '../src/lib/links';
import { insertAt, noteOnNewSession, putNote, selectedOrAll } from '../src/lib/notes';
import { unpackFiles } from '../src/lib/pack';
import {
  base,
  inside,
  osc7,
  parent,
  projectKey,
  repoName,
  resolvePath,
  samePath,
  shellQuote,
  slug,
  split,
  trim,
} from '../src/lib/paths';
import { commandInfo, scriptsOf, sortCommands, topCommands } from '../src/lib/project';
import { commitPrompt, unfence } from '../src/lib/prompts';
import { epoch, fmtLeft, meterLevel, textOn } from '../src/lib/usage';

describe('errors', () => {
  it('normalises Rust errors, Error objects and anything else', () => {
    expect(toAppError({ kind: 'io', message: 'disk full' })).toEqual({ kind: 'io', message: 'disk full' });
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorKind({ kind: 'not_found', message: 'x' })).toBe('not_found');
    expect(errorKind(new Error('x'))).toBe('error');
  });
});

describe('pack', () => {
  // Same layout as pack() in src-tauri/src/files.rs.
  const pack = (files: [string, number[]][]) => {
    const enc = new TextEncoder();
    const out: number[] = [];
    const u32 = (n: number) => out.push(n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255);
    u32(files.length);
    for (const [name, bytes] of files) {
      const n = enc.encode(name);
      u32(n.length);
      out.push(...n);
      u32(bytes.length);
      out.push(...bytes);
    }
    return new Uint8Array(out).buffer;
  };

  it('decodes names and contents of picked files', () => {
    expect(unpackFiles(pack([]))).toEqual([]);
    const files = unpackFiles(
      pack([
        ['añ.csv', [1, 2, 3]],
        ['b', []],
      ]),
    );
    expect(files.map((f) => f.name)).toEqual(['añ.csv', 'b']);
    expect([...files[0]!.bytes]).toEqual([1, 2, 3]);
  });

  it('rejects a truncated buffer', () => {
    expect(() => unpackFiles(pack([['x', [1, 2]]]).slice(0, 10))).toThrow(/truncated/);
  });
});

describe('paths', () => {
  it('splits, trims and goes up', () => {
    expect(base('/a/b/')).toBe('b');
    expect(trim('/a/b//')).toBe('/a/b');
    expect(trim('/')).toBe('/');
    expect(split('/a/b')).toEqual(['/a/', 'b']);
    expect(split('proj')).toEqual(['~/', 'proj']);
    expect(parent('/a/b', null)).toBe('/a/');
    expect(parent('~', '/home/u')).toBe('/home/');
  });

  it('compares like the OS does', () => {
    expect(samePath('C:\\Code\\App', 'c:/code/app/', 'win32')).toBe(true);
    expect(samePath('/Code/App', '/code/app', 'linux')).toBe(false);
    expect(inside('/r-worktrees/feat-ab/src', '/r-worktrees/feat-ab', 'linux')).toBe(true);
    expect(inside('/r-worktrees/feat-ab', '/r-worktrees/feat-a', 'linux')).toBe(false);
  });

  it('reads OSC 7 from every shell', () => {
    expect(osc7('file://host/home/u/my%20app', 'linux')).toBe('/home/u/my app');
    expect(osc7('file://localhost/C:/Code', 'win32')).toBe('C:/Code');
    expect(osc7('file://localhost/c/Code', 'win32')).toBe('C:/Code');
    expect(osc7('file://localhost/C:\\Code', 'win32')).toBe('C:/Code');
    expect(osc7('nonsense', 'linux')).toBe('');
  });

  it('quotes one argument for each shell', () => {
    expect(shellQuote("it's", 'posix')).toBe(`'it'\\''s'`);
    expect(shellQuote('it’s', 'pwsh')).toBe(`'it''s'`);
    expect(shellQuote('say "hi"', 'cmd')).toBe(`"say 'hi'"`);
  });

  it('resolves terminal paths and names repos and tasks', () => {
    expect(resolvePath('./src/a.ts', '/p')).toBe('/p/src/a.ts');
    expect(resolvePath('C:\\x\\a.ts', '/p')).toBe('C:\\x\\a.ts');
    expect(repoName('/code/brisa-worktrees/feat-x')).toBe('brisa');
    expect(repoName('/code/brisa/')).toBe('brisa');
    expect(projectKey('C:\\Code\\my-app')).toBe('ccodemyapp');
    expect(slug('Arregla el login cuando el email lleva mayúsculas')).toBe('arregla-el-login-cuando-el');
  });
});

describe('git', () => {
  const STATUS = [
    '# branch.oid abc123',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -1',
    '1 M. N... 100644 100644 100644 aaa bbb src/a b.ts',
    '1 .D N... 100644 100644 000000 aaa bbb gone.ts',
    '2 R. N... 100644 100644 100644 aaa bbb R100 new.ts',
    'old.ts',
    'u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.ts',
    '? notes.txt',
    '',
  ].join('\0');

  it('parses porcelain v2 with renames, spaces and conflicts', () => {
    const st = parseStatus(STATUS, '/r/app');
    expect(st).toMatchObject({
      name: 'app',
      branch: 'main',
      upstream: 'origin/main',
      oid: 'abc123',
      ahead: 2,
      behind: 1,
    });
    expect(st.staged).toEqual([
      { path: 'src/a b.ts', s: 'M' },
      { path: 'new.ts', s: 'R' },
    ]);
    expect(st.changed).toEqual([
      { path: 'gone.ts', s: 'D' },
      { path: 'conflict.ts', s: 'U' },
    ]);
    expect(st.untracked).toEqual([{ path: 'notes.txt', s: '?' }]);
    expect(st.count).toBe(5);
    expect(parseStatus('# branch.head (detached)\0', '/r').detached).toBe(true);
  });

  it('marks files and their folders', () => {
    const marks = fileMarks({
      staged: [{ path: 'src/a.ts', s: 'A' }],
      changed: [
        { path: 'src/b.ts', s: 'M' },
        { path: 'lib/c.ts', s: 'D' },
      ],
      untracked: [{ path: 'src/new/d.ts', s: '?' }],
    });
    expect(marks).toEqual({ 'src/a.ts': 'new', 'src/b.ts': 'mod', 'lib/c.ts': 'del', 'src/new/d.ts': 'new' });
    expect(folderMarks(marks)).toEqual({ src: 'mod', 'src/new': 'new', lib: 'del' });
  });

  it('parses worktrees, logs and commit files', () => {
    const wts = parseWorktrees(
      'worktree /r\nHEAD a\nbranch refs/heads/main\n\nworktree /r-worktrees/x\nHEAD b\nbranch refs/heads/feat/x\nlocked busy\n\nworktree /d\nHEAD c\ndetached\n',
    );
    expect(wts).toEqual([
      { path: '/r', branch: 'main', locked: null },
      { path: '/r-worktrees/x', branch: 'feat/x', locked: 'busy' },
      { path: '/d', branch: '', locked: null },
    ]);
    expect(parseLog('a1\tFix it\t2 hours ago\n')).toEqual([
      { hash: 'a1', subject: 'Fix it', when: '2 hours ago' },
    ]);
    expect(parseNameStatus('M\tsrc/a.ts\nR100\told.ts\tnew.ts\n')).toEqual([
      { s: 'M', path: 'src/a.ts' },
      { s: 'R', path: 'new.ts' },
    ]);
  });

  it('names task branches from the request', () => {
    expect(branchKind('Arregla el login')).toBe('fix/');
    expect(branchKind('Refactoriza el parser')).toBe('refactor/');
    expect(branchKind('Actualiza las dependencias')).toBe('chore/');
    expect(branchKind('Añade un modo oscuro')).toBe('feat/');
    expect(branchName('Add dark mode', 'x1')).toBe('feat/add-dark-mode');
    expect(branchName('¿?', 'x1')).toBe('feat/x1');
    expect(taskDir('/r/app', 'feat/a')).toBe('/r/app-worktrees/feat-a');
    expect(LOCAL_FILE.test('.env')).toBe(true);
    expect(LOCAL_FILE.test('config/app.local.json')).toBe(true);
    expect(LOCAL_FILE.test('src/env.ts')).toBe(false);
  });
});

describe('Claude Code settings', () => {
  const EXE = 'C:\\Apps\\Brisa\\brisa.exe';

  it("adds our hooks next to the user's and removes only ours", () => {
    const mine = { hooks: [{ type: 'command', command: 'say done' }] };
    const obj = applyHooks({ hooks: { Stop: [mine] }, theme: 'dark' }, true, EXE);
    expect(obj.hooks.Stop).toHaveLength(2);
    expect(obj.hooks.PostToolUse[0].matcher).toBe('Edit|MultiEdit|Write|NotebookEdit');
    expect(hooksIn(obj)).toBe(true);
    expect(hooksCurrent(obj, EXE)).toBe(true);
    expect(hooksCurrent(obj, '/other/brisa')).toBe(false);
    const off = applyHooks(obj, false, EXE);
    expect(off).toEqual({ hooks: { Stop: [mine] }, theme: 'dark' });
  });

  it('recognises old versions of our commands', () => {
    expect(isOurCmd(exeCmd(EXE, 'hook'), 'hook')).toBe(true);
    expect(isOurCmd('"/Applications/Brisa.app/Contents/MacOS/brisa" status', 'status')).toBe(true);
    expect(isOurCmd('sh -c "cat >> ~/.brisa/events.tsv"', 'hook')).toBe(true);
    expect(isOurCmd('npx ccusage statusline', 'status')).toBe(false);
  });

  it("keeps the user's statusLine and gives it back", () => {
    const theirs = { type: 'command', command: 'npx ccusage statusline', padding: 0 };
    const obj: Record<string, unknown> = { statusLine: theirs };
    const prev = applyStatusLine(obj, true, EXE, null);
    expect(prev).toEqual(theirs);
    expect(obj.statusLine).toEqual({ ...theirs, command: exeCmd(EXE, 'status') });
    expect(applyStatusLine(obj, false, EXE, prev)).toBeNull();
    expect(obj.statusLine).toEqual(theirs);
    const none: Record<string, unknown> = {};
    applyStatusLine(none, true, EXE, null);
    applyStatusLine(none, false, EXE, null);
    expect(none).toEqual({});
  });

  it('parses settings with a BOM and refuses comments', () => {
    expect(parseSettings('\uFEFF{"a":1}')).toEqual({ a: 1 });
    expect(parseSettings('  ')).toEqual({});
    expect(() => parseSettings('{ // no\n}')).toThrow();
  });
});

describe('project', () => {
  it('finds scripts for each tool', () => {
    const s = scriptsOf({
      packageJson: { scripts: { dev: 'vite', test: 'vitest' } },
      locks: { pnpm: true, yarn: false, bun: false },
      denoJson: { tasks: { start: 'x' } },
      composerJson: { scripts: { 'post-install-cmd': 'x', lint: 'y' } },
      artisan: false,
      makefile: 'build:\n\tgo build\nVAR := 1\n.PHONY: build\n%.o: %.c\n',
      justfile: '@deploy env:\n  echo\n',
    });
    expect(s.map((x) => x.cmd)).toEqual([
      'pnpm run dev',
      'pnpm run test',
      'deno task start',
      'composer run lint',
      'make build',
      'just deploy',
    ]);
  });

  it('reads commands and skills', () => {
    expect(commandInfo('---\nname: deploy\ndescription: "Ship it"\n---\nRun $ARGUMENTS')).toEqual({
      desc: 'Ship it',
      args: true,
      name: 'deploy',
    });
    expect(commandInfo('# Review the diff\nmore').desc).toBe('Review the diff');
    const list = [
      { name: 'b', scope: 'global' as const, desc: '', args: false },
      { name: 'a', scope: 'project' as const, desc: '', args: false },
      { name: 'c', scope: 'global' as const, desc: '', args: false },
    ];
    expect(sortCommands(list, { c: 3 }).map((c) => c.name)).toEqual(['a', 'c', 'b']);
    expect(topCommands(list, { c: 3, b: 1 }).map((c) => c.name)).toEqual(['c', 'b']);
  });
});

describe('usage', () => {
  it('formats time left and levels', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(fmtLeft(now / 1000 + 25 * 60, now)).toBe('25m');
    expect(fmtLeft(now / 1000 + 3 * 3600 + 600, now)).toBe('3h 10m');
    expect(fmtLeft(now / 1000 + 50 * 3600, now)).toBe('2d 2h');
    expect(epoch('2026-01-01T00:00:00Z')).toBe(now / 1000);
    expect(meterLevel(59)).toBe('');
    expect(meterLevel(60)).toBe('warn');
    expect(meterLevel(85)).toBe('hot');
    expect(textOn('#f0b54a', 'dark', 'light')).toBe('dark');
    expect(textOn('#3b3b8f', 'dark', 'light')).toBe('light');
  });
});

describe('highlight', () => {
  it('picks the language by name and extension', () => {
    const known = (l: string) => ['typescript', 'xml', 'dockerfile', 'bash'].includes(l);
    expect(langOf('/a/App.tsx', known)).toBe('typescript');
    expect(langOf('Comp.vue', known)).toBe('xml');
    expect(langOf('Dockerfile.dev', known)).toBe('dockerfile');
    expect(langOf('.env.local', known)).toBe('bash');
    expect(langOf('a.unknown', known)).toBeNull();
  });

  it('closes and reopens spans at line breaks', () => {
    expect(balanceLines('<span class="c">/* a\nb */</span>x')).toEqual([
      '<span class="c">/* a</span>',
      '<span class="c">b */</span>x',
    ]);
  });

  it('classes diff lines and highlights each side', () => {
    expect(['@@ -1 +1 @@', '+a', '-b', '+++ b/x', ' c'].map(diffClass)).toEqual(['dh', 'da', 'dd', '', '']);
    const lines = [' 1 file changed', '@@ -1 +1 @@', '-old', '+new', ' same'];
    const html = highlightDiff(lines, (code) => code.split('\n').map((l) => `<b>${l}</b>`));
    expect(html[0]).toBeUndefined();
    expect(html[2]).toBe('-<b>old</b>');
    expect(html[3]).toBe('+<b>new</b>');
    expect(html[4]).toBe(' <b>same</b>');
  });
});

describe('links', () => {
  it('finds paths with lines and skips URLs', () => {
    const found = pathsIn('see src/app.ts:12 and "my file.md" at https://x.com/a.js');
    expect(found.map((f) => [f.path, f.line])).toEqual([
      ['src/app.ts', 12],
      ['my file.md', 0],
    ]);
    expect(linkable('src/app.ts')).toBe(true);
    expect(linkable('v1.2')).toBe(false);
    expect(linkable('Cargo.lock')).toBe(true);
  });

  it('finds pieces of attached paths split over rows', () => {
    const p = '/tmp/brisa/lx3-pegado.png';
    expect(attachedPieces(`│ > ${p.slice(0, 12)}`, [p])).toEqual([{ path: p, at: 4, length: 12 }]);
    expect(attachedPieces(`${p.slice(12)} │`, [p])).toEqual([{ path: p, at: 0, length: p.length - 12 }]);
    expect(attachedPieces(`whole ${p}`, [p])).toEqual([]);
    expect(attachName('', 'image/png')).toBe('pegado.png');
    expect(attachName('my photo (1).jpeg', 'image/jpeg')).toBe('my_photo_1_.jpeg');
  });
});

describe('icons', () => {
  it('chooses by name, then the longest extension', () => {
    expect(iconName('package.json', false)).toBe('nodejs');
    expect(iconName('home.blade.php', false)).toBe('laravel');
    expect(iconName('x.unknownext', false)).toBe('file');
    expect(iconName('src', true, true)).toBe('folder-src-open');
    expect(iconName('whatever', true)).toBe('folder');
  });
});

describe('prompts', () => {
  it('writes in the interface language and cuts big diffs', () => {
    const es = commitPrompt('es', { log: '', stat: '1 file', diff: 'x'.repeat(30000), news: [] });
    expect(es).toContain('(ninguno)');
    expect(es).toContain('(recortado)');
    expect(commitPrompt('en', { log: 'a', stat: '', diff: 'd', news: ['n.ts'] })).toContain(
      'New untracked files:\nn.ts',
    );
    expect(unfence('```\nfeat: x\n```')).toBe('feat: x');
  });
});

describe('notes', () => {
  it('acts on the selection or on everything', () => {
    expect(selectedOrAll('hola mundo', 0, 4)).toBe('hola');
    expect(selectedOrAll('hola mundo', 10, 5)).toBe('mundo');
    expect(selectedOrAll('hola mundo', 3, 3)).toBe('hola mundo');
  });
  it('pastes at the caret or over the selection', () => {
    expect(insertAt('ab', 1, 1, 'X')).toEqual({ value: 'aXb', caret: 2 });
    expect(insertAt('abcd', 3, 1, 'X')).toEqual({ value: 'aXd', caret: 2 });
    expect(insertAt('', 5, 5, 'hi')).toEqual({ value: 'hi', caret: 2 });
  });
  it('keeps notes per conversation, recent ones only', () => {
    const day = 864e5;
    let m = putNote({}, 'a', 'uno', 1000 * day);
    m = putNote(m, 'b', 'dos', 1001 * day);
    expect(Object.keys(m)).toEqual(['b', 'a']);
    expect(putNote(m, 'a', '  ', 1001 * day)).toEqual({ b: { text: 'dos', at: 1001 * day } });
    // Older than 180 days: dropped.
    expect(Object.keys(putNote(m, 'c', 'tres', 1300 * day))).toEqual(['c']);
  });
  it('the note saved for a conversation wins over the tab text', () => {
    expect(noteOnNewSession('tab', { text: 'guardada', at: 1 })).toEqual({ text: 'guardada', save: false });
    expect(noteOnNewSession('tab', undefined)).toEqual({ text: 'tab', save: true });
    expect(noteOnNewSession('', undefined)).toEqual({ text: '', save: false });
  });
});
