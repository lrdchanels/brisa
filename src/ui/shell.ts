// The window's static structure: the title bar with tabs, the explorer, the terminals, the
// viewer, the git panel, the dock, and the dialogs (launcher, palette, settings). Painted once on
// start (and again if the language changes); the views fill it in.

import { APP } from '../app.config';
import { t } from '../i18n';
import { el, type Html, html } from './html';
import {
  ICON_CLOSE,
  ICON_FOLDER,
  ICON_MAX,
  ICON_MIN,
  ICON_NEW,
  ICON_NOTES,
  ICON_SETTINGS,
  icon,
} from './icons';

/** "<kbd>keys</kbd> label · …" from pairs. */
const keyHints = (pairs: [string, string][]): Html =>
  html`${pairs.map(([k, label], i) => html`${i ? ' · ' : ''}<kbd>${k}</kbd> ${label}`)}`;

/** The shortcuts on the welcome screen; `k` is the modifier ("Ctrl+Shift+" or "⌘"). */
export function welcomeHint(k: string): HTMLElement {
  return el(
    html`<p class="hint">${keyHints([
      [`${k}T`, t('shell.new')],
      [`${k}W`, t('shell.close')],
      [`${k}1‑9`, t('shell.switch')],
      [`${k}K`, t('shell.palette')],
      [`${k}P`, t('shell.openFile')],
      [`${k}F`, t('shell.find')],
      [`${k}G`, t('shell.git')],
      [`${k}B`, t('shell.files')],
    ])}<br>${t('shell.viewer')} ${keyHints([
      ['Ctrl+F', t('shell.find')],
      ['Esc', t('shell.close')],
    ])} · ${t('shell.claudeDictate')} · ${keyHints([['Esc Esc', t('shell.goBackEarlierPrompt')]])}</p>`,
  );
}

export function paintShell(): void {
  document.body.innerHTML = String(html`
<header id="bar" data-tauri-drag-region>
  <span id="brand" data-tauri-drag-region>${APP.name}</span>
  <button id="filesbtn" title="${t('common.files')}" aria-label="${t('common.files')}">${ICON_FOLDER}</button>
  <div id="tabs" role="tablist"></div>
  <button id="new" title="${t('shell.newSession')}" aria-label="${t('shell.newSession')}">${ICON_NEW}</button>
  <span class="grow" data-tauri-drag-region></span>
  <button id="gitpill" hidden></button>
  <button id="notesbtn" title="${t('notes.title')}" aria-label="${t('notes.title')}">${ICON_NOTES}</button>
  <button id="cfgbtn" title="${t('common.settings')}" aria-label="${t('common.settings')}">${ICON_SETTINGS}</button>
  <div id="wctl"><button id="wmin" title="${t('shell.minimize')}" aria-label="${t('shell.minimize')}">${ICON_MIN}</button><button id="wmax" title="${t('shell.maximize')}" aria-label="${t('shell.maximize')}">${ICON_MAX}</button><button id="wclose" title="${t('common.close')}" aria-label="${t('common.close')}">${ICON_CLOSE}</button></div>
</header>
<div id="mid">
<aside id="files" hidden aria-label="${t('common.files')}"><div class="fhead"><input id="fq" placeholder="${t('shell.findFile2')}" spellcheck="false" autocomplete="off" aria-label="${t('shell.findFile')}"><button id="fref" title="${t('shell.refresh')}" aria-label="${t('shell.refresh')}">${icon('refresh')}</button><button id="fcol" title="${t('shell.collapseAll')}" aria-label="${t('shell.collapseAll')}">${icon('collapse')}</button></div><div id="ftree"></div></aside>
<main id="stage">
  <div id="find" hidden><input id="findq" placeholder="${t('shell.find2')}" spellcheck="false" aria-label="${t('common.findTerminal')}"><span id="findn"></span><button id="findp" aria-label="${t('shell.previous')}">${icon('up')}</button><button id="findnx" aria-label="${t('shell.next')}">${icon('down')}</button><button id="findx" aria-label="${t('shell.closeSearch')}">${icon('x')}</button></div>
  <section id="welcome">
    <h1>${APP.name}<span>.</span></h1>
    <p>${t('shell.lightweightTerminalMadeWorking')}</p>
    <ul>
      <li>${t('shell.tabsPerProjectDot')}</li>
      <li>${t('shell.shiftEnterMultiLine')}</li>
      <li>${t('shell.oneClickShortcutsInit')}</li>
    </ul>
    <p id="wmsg"></p>
    <button class="cta" id="wbtn" hidden>${t('shell.openSession')}</button>
  </section>
</main>
<section id="gdiff" hidden aria-label="${t('shell.fileChanges')}"><div id="gdt" hidden></div><div class="gdh"><span id="gdn"></span><input id="gdf" hidden placeholder="${t('shell.find2')}" spellcheck="false" aria-label="${t('shell.findFile3')}"><span id="gdfn"></span><button id="gdmd" hidden title="${t('shell.viewTextFormatted')}">${t('common.text')}</button><button id="gdcp" title="${t('shell.copyContents')}" aria-label="${t('shell.copyContents')}">${t('common.copy')}</button><button id="gdc" aria-label="${t('common.closeTab')}">${icon('x')}</button></div><pre id="gdp" tabindex="-1"></pre><div id="gddrop" hidden>${t('shell.dropHereOpenFile')}</div></section>
<aside id="git" hidden>
  <div class="ghead"><div id="grepo"><b id="gname"></b><small id="gpath"></small></div><button id="gclose" aria-label="${t('shell.closePanel')}">${icon('x')}</button></div>
  <div id="gnone" hidden><p class="lh">${t('shell.folderIsntGitRepository')}</p><button id="ginit" class="gbtn">git init</button></div>
  <div class="gbr"><button id="gbranch" class="gbtn"></button><span id="gsync"></span></div>
  <div id="gbranches" hidden><input id="gbf" placeholder="${t('shell.findCreateBranch')}" spellcheck="false"><div id="gbl"></div></div>
  <div class="gact"><button class="gbtn" data-g="pull">Pull</button><button class="gbtn" data-g="push">Push</button><button class="gbtn" data-g="fetch" title="${t('shell.getsWhatsNewRemote')}">Fetch</button><button class="gbtn" data-g="stash" title="${t('shell.savesUncommittedChangesIncluding')}">Stash</button><button class="gbtn" data-g="pop" title="${t('shell.bringsBackLastChanges')}">Pop</button></div>
  <p id="gmsg"></p>
  <div id="gfiles"></div>
  <div id="gcommit"><div class="gcbox"><textarea id="gcm" rows="4" placeholder="${t('shell.commitMessageEmptyClaude')}"></textarea></div><div class="gcrow"><button id="gcb" class="cta">${t('common.commitPush')}</button></div></div>
  <div class="gsec" id="gwth" hidden><button id="gwtt" class="gfold">${t('common.parallelTasksWorktrees')}</button><button id="gwtn">${t('shell.newTask')}</button></div>
  <div id="gwt"></div>
  <div class="gsec"><button id="glogh" class="gfold">${t('common.history')}</button><span class="gacts"><button id="gundo" title="${t('shell.undoesLastCommitChanges')}">${t('common.undoLast')}</button><button id="gamend" title="${t('shell.changesLastCommitsMessage')}">${t('common.amendLast')}</button></span></div>
  <div id="glog"></div>
</aside>
<aside id="notes" hidden aria-label="${t('notes.title')}">
  <div class="ghead"><b>${t('notes.title')}</b><button id="nclose" aria-label="${t('shell.closePanel')}">${icon('x')}</button></div>
  <textarea id="ntext" placeholder="${t('notes.placeholder')}" spellcheck="false" aria-label="${t('notes.title')}"></textarea>
  <div class="nacts"><button class="gbtn" id="npaste" title="${t('notes.pasteHint')}">${t('notes.paste')}</button><button class="gbtn" id="ncopy" title="${t('notes.copyHint')}">${t('common.copy')}</button><button class="gbtn" id="nsend" title="${t('notes.sendHint')}">${t('notes.send')}</button><button class="gbtn" id="nclear">${t('notes.clear')}</button></div>
</aside>
</div>
<input type="file" id="filein" multiple hidden>
<div id="set" role="dialog" aria-modal="true" aria-labelledby="sett"><div id="setbox">
  <h2 id="sett">${t('common.settings')}</h2>
  <label class="sr"><span>${t('shell.font')}</span><select id="sfont"></select></label>
  <label class="sr">Shell<select id="sshell"></select></label>
  <label class="sr"><span>${t('shell.language')}</span><select id="slang"></select></label>
  <div class="sr"><span>${t('shell.accentColor')}</span><span id="saccents"><label class="swc" title="${t('shell.customColor')}"><input type="color" id="saccent" aria-label="${t('shell.customColor')}"></label></span></div>
  <label class="chk"><input type="checkbox" id="snotify"> <span>${t('shell.systemNotificationsWhenClaude')}</span></label>
  <label class="chk"><input type="checkbox" id="ssound"> <span>${t('shell.soundNotifications')}</span></label>
  <label class="chk"><input type="checkbox" id="stray"> <span>${t('shell.systemTrayIcon')}</span></label>
  <div class="sr"><span><span>${t('shell.claudeCodeIntegration')}</span><small id="sintst"></small></span><button id="sint" class="gbtn"></button></div>
  <div class="sr"><span><span>${t('shell.settingsFile')}</span><small>${t('shell.colorsRecentsSettingsJson')}</small></span><span class="sbtns"><button id="sexport" class="gbtn">${t('shell.export')}</button><button id="simport" class="gbtn">${t('shell.import')}</button></span></div>
  <p id="smsg"></p>
  <small id="sver" class="lh"></small>
  <button id="sclose" class="cta">${t('shell.done')}</button>
</div></div>
<div id="pal" role="dialog" aria-modal="true" aria-label="${t('common.commandPalette')}"><div id="palbox"><input id="palq" spellcheck="false" autocomplete="off"><p id="palerr"></p><div id="pall"></div></div></div>
<div id="peek" hidden><img alt=""><span></span></div>
<div id="woffer" hidden role="dialog" aria-labelledby="woffert">
  <b id="woffert">${t('shell.claudeCodeIntegration')}</b>
  <p>${t('shell.turnClaudeCodeIntegration')}</p>
  <span class="sbtns"><button id="wofferyes" class="gbtn">${t('common.turn')}</button><button id="wofferno" class="gbtn">${t('shell.notNow')}</button></span>
</div>
<footer id="dock" hidden>
  <div id="chips"></div>
  <div id="usage" hidden></div>
</footer>
<div id="launch" role="dialog" aria-modal="true" aria-labelledby="lt">
  <div id="box">
    <h2 id="lt">${t('shell.newSession')}</h2>
    <input id="dir" spellcheck="false" autocomplete="off" aria-label="${t('shell.projectFolder')}" placeholder="${t('shell.typeFilter')}">
    <div id="list"></div>
    <div id="modes">
      <button data-m="claude"><b>${t('shell.new2')}</b><small>Ctrl+Enter</small></button>
      <button data-m="restore"><b>${t('shell.continue2')}</b><small>Enter</small></button>
      <button data-m="resume"><b>${t('shell.pick')}</b><small>--resume</small></button>
      <button data-m="shell"><b>Shell</b><small>Shift+Enter</small></button>
    </div>
    <p id="err"></p>
    <span class="hint">${keyHints([
      ['↑↓', t('shell.choose')],
      ['Tab', t('shell.enter')],
      ['⌫', t('shell.goUp')],
      ['Enter', t('shell.continue')],
      ['Ctrl+Enter', t('shell.new')],
      ['Shift+Enter', t('shell.shell')],
      ['Esc', t('shell.close')],
    ])}</span>
  </div>
</div>`);
}
