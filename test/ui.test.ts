import { afterEach, describe, expect, it } from 'vitest';
import { keysLabel, matches } from '../src/commands';
import { list, resolveLocale, setLocale, t } from '../src/i18n';
import { en } from '../src/i18n/en';
import { es } from '../src/i18n/es';
import { el, html, raw } from '../src/ui/html';

afterEach(() => {
  setLocale('es');
});

describe('html', () => {
  it('escapes interpolations but not nested templates or raw()', () => {
    const name = '<b>"x"</b>';
    expect(String(html`<p>${name}</p>`)).toBe('<p>&lt;b&gt;&quot;x&quot;&lt;/b&gt;</p>');
    expect(String(html`<ul>${['a', 'b'].map((x) => html`<li>${x}</li>`)}</ul>`)).toBe(
      '<ul><li>a</li><li>b</li></ul>',
    );
    expect(String(html`${raw('<i></i>')}${null}${false}`)).toBe('<i></i>');
  });

  it('el() returns the first element', () => {
    expect(el(html`<div class="x"><span></span></div>`).className).toBe('x');
  });
});

describe('i18n', () => {
  it('fills placeholders in each language', () => {
    setLocale('es');
    expect(t('find.of', { i: 2, n: 5 })).toBe('2 de 5');
    setLocale('en');
    expect(t('find.of', { i: 2, n: 5 })).toBe('2 of 5');
  });

  it('keeps the same placeholders in every locale', () => {
    const vars = (s: unknown) =>
      [...String(typeof s === 'string' ? s : JSON.stringify(s)).matchAll(/\{(\w+)\}/g)]
        .map((m) => m[1])
        .sort();
    for (const k of Object.keys(es) as (keyof typeof es)[]) expect(vars(en[k]), k).toEqual(vars(es[k]));
  });

  it('resolves the system language with a Spanish fallback', () => {
    expect(resolveLocale('system', ['en-GB'])).toBe('en');
    expect(resolveLocale('system', ['fr-FR', 'es-ES'])).toBe('es');
    expect(resolveLocale('system', ['de-DE'])).toBe('es');
    expect(resolveLocale('en', ['es-ES'])).toBe('en');
    // A stored value with no dictionary falls back instead of breaking t().
    expect(resolveLocale('xx' as 'en')).toBe('es');
  });

  it('joins lists in the current language', () => {
    setLocale('es');
    expect(list(['A', 'B', 'C'])).toBe('A, B y C');
  });
});

describe('commands', () => {
  it('matches shortcuts with mod = Ctrl off macOS', () => {
    const ev = { key: 'H', ctrlKey: true, metaKey: false, shiftKey: true, altKey: false };
    expect(matches('mod+shift+h', ev)).toBe(true);
    expect(matches('mod+h', ev)).toBe(false);
    expect(keysLabel('mod+shift+h', 'Mayús')).toBe('Ctrl+Mayús+H');
  });
});
