import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP } from '../src/app.config';
import { platform, STORE_KEYS } from '../src/platform';
import { InvalidBackupError, legacyConfig, NewerVersionError, store } from '../src/store';
import { Doc, mergeDefaults } from '../src/store/doc';

beforeEach(async () => {
  localStorage.clear();
  store.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mergeDefaults', () => {
  it('fills missing fields deeply; arrays and values from the saved data win', () => {
    const defaults = { a: 1, nested: { x: true, y: 'y' }, list: [1, 2] };
    expect(mergeDefaults(defaults, { nested: { x: false }, list: [] })).toEqual({
      a: 1,
      nested: { x: false, y: 'y' },
      list: [],
    });
  });

  it('ignores keys that would reach the prototype chain', () => {
    const saved = JSON.parse('{"__proto__": {"polluted": true}, "nested": {"constructor": {"x": 1}}}');
    const out = mergeDefaults({ nested: { a: 1 } }, saved) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect((out as { polluted?: unknown }).polluted).toBeUndefined();
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect(out.nested).toEqual({ a: 1 });
  });
});

describe('Doc', () => {
  const doc = () =>
    new Doc<{ name: string; tags: string[] }>({
      key: 'sessions',
      version: 3,
      defaults: () => ({ name: '', tags: [] }),
      migrations: {
        1: (old) => ({ name: old.title }),
        2: (old) => ({ ...old, tags: ['migrated'] }),
      },
    });

  it('uses defaults when nothing is stored', () => {
    expect(doc().hydrate(null)).toEqual({ name: '', tags: [] });
  });

  it('runs every migration from the stored version', () => {
    expect(doc().hydrate({ version: 1, value: { title: 'old' } })).toEqual({
      name: 'old',
      tags: ['migrated'],
    });
    expect(doc().hydrate({ version: 2, value: { name: 'n' } })).toEqual({ name: 'n', tags: ['migrated'] });
  });

  it('undoes a change when saving fails', async () => {
    const d = doc();
    vi.spyOn(platform, 'write').mockRejectedValueOnce(new Error('disk full'));
    await expect(
      d.update((v) => {
        v.name = 'lost';
      }),
    ).rejects.toThrow('disk full');
    expect(d.value.name).toBe('');
  });

  it('refuses data from a newer version', () => {
    expect(() => doc().hydrate({ version: 4, value: {} })).toThrow(NewerVersionError);
  });

  it('saves and loads through the platform', async () => {
    const d = doc();
    d.value.name = 'saved';
    await d.save();
    expect(await platform.read('sessions')).toEqual({ version: 3, value: { name: 'saved', tags: [] } });
    const other = doc();
    await other.load();
    expect(other.value.name).toBe('saved');
  });
});

describe('backup', () => {
  it("round-trips the configuration, keeping this machine's integration", async () => {
    await store.config.update((c) => {
      c.preferences.accent = '#4f9dff';
      c.ui.recents = ['/p'];
      c.integration.hooks = true;
    });
    const text = store.backup();
    expect(JSON.parse(text).app).toBe(APP.id);
    expect(JSON.parse(text).docs.sessions).toBeUndefined();

    store.reset();
    await store.restore(text);
    expect(store.config.value.preferences.accent).toBe('#4f9dff');
    expect(store.config.value.ui.recents).toEqual(['/p']);
    // The integration belongs to this machine: what was there before the import stays.
    expect(store.config.value.integration.hooks).toBe(false);
    expect(await platform.read('config')).toMatchObject({ value: { preferences: { accent: '#4f9dff' } } });
  });

  it('rejects other files without touching the current state', async () => {
    await store.config.update((c) => {
      c.preferences.font = 'Fira Code';
    });
    await expect(store.restore('not json')).rejects.toThrow(InvalidBackupError);
    await expect(store.restore(JSON.stringify({ app: 'other', docs: {} }))).rejects.toThrow(
      InvalidBackupError,
    );
    await expect(
      store.restore(JSON.stringify({ app: APP.id, docs: { config: { version: 99, value: {} } } })),
    ).rejects.toThrow(NewerVersionError);
    expect(store.config.value.preferences.font).toBe('Fira Code');
  });

  it('rejects values the settings could never produce, and impossible versions', async () => {
    const backup = (docs: Record<string, unknown>) => JSON.stringify({ app: APP.id, format: 1, docs });
    // An unknown locale used to be saved and then broke every t() call on the next launch.
    await expect(
      store.restore(backup({ config: { version: 1, value: { preferences: { locale: 'xx' } } } })),
    ).rejects.toThrow(InvalidBackupError);
    await expect(
      store.restore(backup({ config: { version: 1, value: { preferences: { accent: 'red' } } } })),
    ).rejects.toThrow(InvalidBackupError);
    await expect(
      store.restore(backup({ config: { version: 1, value: { preferences: { fontSize: 99 } } } })),
    ).rejects.toThrow(InvalidBackupError);
    await expect(store.restore(backup({ config: { version: -1e15, value: {} } }))).rejects.toThrow(
      InvalidBackupError,
    );
    expect(await platform.read('config')).toBeNull();
  });
});

describe('Brisa 1.0.0 settings', () => {
  const legacy = (o: Record<string, unknown>) => (k: string) => o[k] ?? null;

  it('are imported from its localStorage keys', () => {
    const r = legacyConfig(
      legacy({
        cfg: {
          accent: '#4fcf8a',
          font: 'Menlo',
          notify: false,
          hooks: true,
          usage: true,
          lang: 'en',
          shell: 'pwsh',
        },
        font: 16,
        recents: ['/a', '/b'],
        colors: { '/a': '#e07a52' },
        'w-git': 420,
        session: { tabs: [{ cwd: '/a', mode: 'claude', sessionId: 'x' }], active: 0 },
      }),
    );
    expect(r?.config.preferences).toMatchObject({
      accent: '#4fcf8a',
      font: 'system',
      fontSize: 16,
      notify: false,
    });
    expect(r?.config.preferences?.locale).toBe('en');
    expect(r?.config.integration).toMatchObject({ hooks: true, usage: true });
    expect(r?.config.ui).toMatchObject({
      recents: ['/a', '/b'],
      colors: { '/a': '#e07a52' },
      widths: { git: 420 },
    });
    expect(r?.sessions?.tabs[0]?.cwd).toBe('/a');
  });

  it('ignore bad values and need the cfg key', () => {
    expect(legacyConfig(legacy({}))).toBeNull();
    const r = legacyConfig(legacy({ cfg: { accent: 'blue', lang: '' }, font: 99 }));
    expect(r?.config.preferences).toMatchObject({ accent: '#7c8cff', fontSize: 14, locale: 'system' });
  });
});

describe('storage keys', () => {
  it('match the whitelist in src-tauri/src/storage.rs', () => {
    const rs = readFileSync(resolve(process.cwd(), 'src-tauri/src/storage.rs'), 'utf8');
    const m = /pub const ALLOWED: &\[&str\] = &\[([^\]]*)\]/.exec(rs);
    expect(m, 'ALLOWED not found in storage.rs').toBeTruthy();
    const rust = [...m![1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    expect(rust).toEqual([...STORE_KEYS]);
  });
});
