// End-to-end tests in a plain browser: the platform falls back to an in-memory demo project, an
// echo terminal and canned git (src/platform/browser.ts). Run `npm run e2e`; `npx playwright test
// --ui` to debug.

import { expect, type Page, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
});

/** Opens a Claude tab in the demo project from the launcher. */
async function openProject(page: Page) {
  const launch = page.getByRole('dialog', { name: 'Nueva sesión' });
  await expect(launch).toBeVisible();
  await launch.getByLabel('Carpeta del proyecto').fill('/home/demo/proyecto/');
  await launch.getByLabel('Carpeta del proyecto').press('Enter');
  await expect(page.locator('.tab')).toHaveCount(1);
}

test('starts with the launcher and opens a tab in a folder', async ({ page }) => {
  await expect(page.getByRole('heading', { name: 'Brisa', exact: true })).toBeVisible();
  const launch = page.getByRole('dialog', { name: 'Nueva sesión' });
  await expect(launch.getByRole('button', { name: 'proyecto/' })).toBeVisible();
  await openProject(page);
  await expect(page.locator('.tab')).toContainText('proyecto');
  await expect(page.locator('#welcome')).toBeHidden();
  // The terminal echoes what is typed.
  await page.locator('.term.on .xterm').click();
  await page.keyboard.type('hola');
  // The renderer may be WebGL (no DOM rows): read the terminal's buffer.
  const screen = () =>
    page.evaluate(() => {
      // biome-ignore lint/suspicious/noExplicitAny: the dev-only debug handle (src/app.ts).
      const b = (window as any).__app.S.active.term.buffer.active;
      let text = '';
      for (let i = 0; i < b.length; i++)
        text += `${b.getLine(i)?.translateToString(true) ?? ''}
`;
      return text;
    });
  await expect.poll(screen).toContain('hola');
});

test('shows a missing folder as an error', async ({ page }) => {
  const launch = page.getByRole('dialog', { name: 'Nueva sesión' });
  await launch.getByLabel('Carpeta del proyecto').fill('/no/existe');
  await launch.getByLabel('Carpeta del proyecto').press('Enter');
  await expect(launch).toContainText('Esa carpeta no existe.');
});

test('git panel: status, branch pill and a file diff', async ({ page }) => {
  await openProject(page);
  const pill = page.locator('#gitpill');
  await expect(pill).toContainText('main');
  await pill.click();
  const git = page.locator('#git');
  await expect(git).toBeVisible();
  await expect(git.locator('#gname')).toHaveText('proyecto');
  await expect(git.locator('#gfiles .gf')).toHaveCount(2);
  await expect(git.locator('#glog')).toContainText('Añade el saludo');
  // A file's diff opens in the viewer.
  await git.locator('#gfiles .gf .fp', { hasText: 'main.ts' }).click();
  await expect(page.locator('#gdiff')).toBeVisible();
  await expect(page.locator('#gdp .da')).toContainText('Hola');
});

test('commit with an empty box asks Claude for the message', async ({ page }) => {
  await openProject(page);
  await page.locator('#gitpill').click();
  await page.locator('#gcb').click();
  await expect(page.locator('#gmsg')).toContainText('Push: hecho');
});

test('explorer lists the project and opens a file in the viewer', async ({ page }) => {
  await openProject(page);
  await page.locator('#filesbtn').click();
  const files = page.locator('#files');
  await expect(files).toBeVisible();
  const readme = files.locator('.fr .nm', { hasText: 'README.md' });
  await expect(readme).toBeVisible();
  await readme.click();
  await expect(page.locator('#gdn')).toHaveText('README.md');
  // The viewer shows its tab bar even with a single file open.
  await expect(page.locator('#gdt .vt')).toHaveCount(1);
  await expect(page.locator('#gdt .vt')).toContainText('README.md');
  // Middle click closes it, also when it is the only one.
  await page.locator('#gdt .vt').click({ button: 'middle' });
  await expect(page.locator('#gdiff')).toBeHidden();
  await expect(page.locator('#gdp')).toContainText('Proyecto de demostración');
});

test('palette finds actions and scripts', async ({ page }) => {
  await openProject(page);
  // Through its command: the key (Ctrl+Shift+K / ⌘K) depends on the OS and the focus.
  await page.evaluate(() =>
    (window as unknown as { __app: { runCommand(id: string): Promise<void> } }).__app.runCommand(
      'palette.open',
    ),
  );
  const pal = page.getByRole('dialog', { name: 'Paleta de comandos' });
  await expect(pal).toBeVisible();
  await expect(pal).toContainText('npm run dev');
  await pal.locator('#palq').fill('ajustes');
  await pal.locator('#palq').press('Enter');
  await expect(page.getByRole('dialog', { name: 'Ajustes' })).toBeVisible();
});

test('settings: accent colour applies and persists', async ({ page }) => {
  await page.locator('#dir').press('Escape');
  await page.locator('#cfgbtn').click();
  const set = page.getByRole('dialog', { name: 'Ajustes' });
  await set.getByRole('button', { name: 'Verde' }).click();
  const acc = () => page.evaluate(() => document.documentElement.style.getPropertyValue('--acc'));
  await expect.poll(acc).toBe('#4fcf8a');
  await page.reload();
  await expect.poll(acc).toBe('#4fcf8a');
});

test('restores the open tabs after a reload', async ({ page }) => {
  await openProject(page);
  await page.reload();
  await expect(page.locator('.tab')).toHaveCount(1);
  await expect(page.locator('.tab')).toContainText('proyecto');
});

test('the interface switches to English', async ({ page }) => {
  await page.evaluate(() => {
    const k = 'brisa:config';
    const doc = JSON.parse(localStorage.getItem(k) ?? '{"version":1,"value":{}}');
    doc.value.preferences = { ...doc.value.preferences, locale: 'en' };
    localStorage.setItem(k, JSON.stringify(doc));
  });
  await page.reload();
  await expect(page.getByRole('dialog', { name: 'New session' })).toBeVisible();
  await expect(page.locator('#welcome')).toContainText('lightweight terminal');
});

test('notes: per tab, sent to the terminal, kept after a reload', async ({ page }) => {
  await openProject(page);
  // The integration offer (a modal) shows once a tab is open: dismissed so it doesn't cover the panel.
  await page
    .getByRole('dialog', { name: 'Integración con Claude Code' })
    .getByRole('button', { name: 'Ahora no' })
    .click();
  await page.locator('#notesbtn').click();
  const notes = page.getByRole('textbox', { name: 'Notas' });
  await expect(notes).toBeVisible();
  await notes.fill('borrar esto');
  // Clearing asks first.
  await page.locator('#nclear').click();
  await expect(page.locator('#nclear')).toHaveText('¿Vaciar la nota?');
  await page.locator('#nclear').click();
  await expect(notes).toHaveValue('');
  await notes.fill('revisar el login');
  await page.locator('#nsend').click();
  const screen = () =>
    page.evaluate(() => {
      // biome-ignore lint/suspicious/noExplicitAny: the dev-only debug handle (src/app.ts).
      const b = (window as any).__app.S.active.term.buffer.active;
      let text = '';
      for (let i = 0; i < b.length; i++)
        text += `${b.getLine(i)?.translateToString(true) ?? ''}
`;
      return text;
    });
  await expect.poll(screen).toContain('revisar el login');
  // Saved with the tab (after a short pause) and restored on reload, with the panel open.
  await page.waitForTimeout(600);
  await page.reload();
  await expect(page.locator('#notes')).toBeVisible();
  await expect(notes).toHaveValue('revisar el login');
});
