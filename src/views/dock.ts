// The dock under the terminal: one-click chips (attach, voice, Claude's slash commands, your
// most used commands and skills, the project's scripts) and, on the right, Claude's usage:
// context, session and week limits, lines changed and session time.

import { getLocale, t } from '../i18n';
import { RECORDING } from '../lib/links';
import { topCommands } from '../lib/project';
import { clampPct, epoch, fmtLeft, fmtMinutes, meterLevel } from '../lib/usage';
import { platform } from '../platform';
import { byId, integ, prefs, S, saveConfig, type Tab, ui } from '../state';
import type { RateLimits } from '../store';
import { el, html } from '../ui/html';
import { repo } from './git';
import { pickAttach } from './links';
import { beep } from './notify';
import { loadCommands, loadScripts, runClaudeCommand, runScript } from './project';
import { raw, send } from './terminal';

/* ---------- voice ---------- */

// Claude Code's dictation (/voice) in tap mode. The first time it turns it on (Claude Code keeps
// it); after that each press is a tap on Space: with an empty prompt it starts recording, the next
// one stops and sends.
let voiceUntil = 0;
let voiceTimer: ReturnType<typeof setInterval> | null = null;

function recOn(tab: Tab): boolean {
  const b = tab.term.buffer.active;
  for (let y = b.length - 1; y >= Math.max(0, b.length - 8); y--)
    if (RECORDING.test(b.getLine(y)?.translateToString(true) ?? '')) return true;
  return false;
}

function voice(): void {
  const a = S.active;
  if (!a || a.dead) return;
  if (!prefs().voice) {
    saveConfig((c) => {
      c.preferences.voice = true;
    });
    send('/voice tap');
    return;
  }
  // On start it counts as recording until Claude Code's "REC" shows; on stop, off at once.
  voiceUntil = recOn(a) ? 0 : Date.now() + 2000;
  raw(' ');
  voiceWatch();
}

/** The 🎤 turns red while Claude Code records; watched only meanwhile. */
function voiceWatch(): void {
  if (voiceTimer) clearInterval(voiceTimer);
  voiceTimer = setInterval(() => {
    const a = S.active;
    const on = !!a && !a.dead && (Date.now() < voiceUntil || recOn(a));
    document.querySelector('#chips .voice')?.classList.toggle('rec', on);
    if (!on && voiceTimer) {
      clearInterval(voiceTimer);
      voiceTimer = null;
    }
  }, 400);
}

/* ---------- chips ---------- */

const chip = (text: string, title: string, cls: string, onclick: () => void) =>
  Object.assign(el<HTMLButtonElement>(html`<button class="chip ${cls}" title="${title}">${text}</button>`), {
    onclick,
  });
const sepEl = () => el(html`<span class="sep"></span>`);

/** Claude's slash commands that have no key of their own. */
const SLASH = ['/init', '/clear', '/model', '/effort', '/mcp', '/config', '/exit'];

let chipsToken = 0;

export function renderChips(): void {
  const box = byId('chips');
  const claude = S.active?.mode !== 'shell';
  box.replaceChildren(chip(t('dock.attach'), '', '', () => void pickAttach()));
  if (claude) {
    box.append(
      chip(t('dock.voice'), t('dock.dictateClaudeClickSpeak'), 'voice', voice),
      sepEl(),
      ...SLASH.map((c) => chip(c, '', '', () => send(c))),
    );
  }
  // Painted again before scripts and commands arrive: this answer is no longer valid.
  const root = repo()?.root;
  const token = ++chipsToken;
  void Promise.all([loadScripts(root), claude ? loadCommands(root) : Promise.resolve([])]).then(
    ([scripts, cmds]) => {
      if (token !== chipsToken || root !== repo()?.root) return;
      // Of your commands and skills, only the five you use most; all are in the palette.
      const top = topCommands(cmds, ui().cmdUse);
      if (top.length) box.append(sepEl());
      for (const c of top) box.append(chip(`/${c.name}`, c.desc, 'cmd', () => runClaudeCommand(c)));
      // The project's scripts: the first eight; all are in the palette.
      if (scripts.length) box.append(sepEl());
      for (const sc of scripts.slice(0, 8))
        box.append(chip(`▶ ${sc.name}`, sc.cmd, 'run', () => runScript(sc.cmd, sc.name)));
    },
  );
}

/* ---------- usage ---------- */

function meter(name: string, pct: number, extra: string, tip: string): HTMLElement {
  const p = clampPct(pct);
  const m = el(
    html`<span class="um ${meterLevel(p)}" title="${tip}"><span>${name}</span><i><b></b></i><span>${p}%${extra ? ` · ${extra}` : ''}</span></span>`,
  );
  m.querySelector<HTMLElement>('b')?.style.setProperty('width', `${p}%`);
  return m;
}

let usageSig = '';

/** Bottom right: context, session and week; then lines changed and the active tab's session time. */
export function renderUsage(): void {
  const box = byId('usage');
  const a = S.active;
  if (!integ().usage || !a) {
    box.hidden = true;
    return;
  }
  const now = Date.now() / 1000;
  const cw = a.usage?.context_window;
  // Limits are the account's: the latest from any tab counts; it is saved to show on start,
  // before Claude Code sends data again.
  const fresh = S.tabs.filter((tab) => tab.usage?.rate_limits).sort((x, y) => y.usageAt - x.usageAt)[0];
  if (fresh && fresh.usageAt !== ui().lastLimits.at) {
    const lim = fresh.usage.rate_limits as RateLimits;
    saveConfig((c) => {
      c.ui.lastLimits = { at: fresh.usageAt, lim };
    });
  }
  const lim = ui().lastLimits.lim ?? {};
  const cost = a.usage?.cost;
  const model = a.usage?.model?.display_name;
  // Signature of the data: if nothing visible changed, nothing is built.
  const sig = JSON.stringify([
    cw?.used_percentage,
    cw?.context_window_size,
    lim,
    Math.floor(now / 60),
    cost?.total_lines_added,
    cost?.total_lines_removed,
    Math.floor((cost?.total_duration_ms ?? 0) / 60000),
    cost?.total_cost_usd,
    model,
    getLocale(),
  ]);
  if (sig === usageSig) return;
  usageSig = sig;
  const out: HTMLElement[] = [];
  // Before the first answer Claude Code sends the percentage empty (null): context at 0.
  if (cw) {
    const size = cw.context_window_size
      ? ` ${t('dock.kTokens', { n: Math.round(cw.context_window_size / 1000) })}`
      : '';
    out.push(meter(t('dock.context'), cw.used_percentage ?? 0, '', t('dock.contextUsedTab') + size));
  }
  const windows: [RateLimits['five_hour'], string, boolean][] = [
    [lim.five_hour, t('common.session'), false],
    [lim.seven_day, t('dock.week2'), true],
  ];
  for (const [w, name, week] of windows) {
    const at = epoch(w?.resets_at);
    if (!w || !(at > now)) continue;
    const when = new Date(at * 1000).toLocaleString(getLocale(), {
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
    const used = Math.round(w.used_percentage);
    out.push(
      meter(
        name,
        used,
        week ? when : fmtLeft(at),
        t('dock.usedLeftResets', {
          name,
          used,
          left: 100 - used,
          when,
          left_time: fmtLeft(at),
        }),
      ),
    );
  }
  // The tab's session so far: lines changed and duration; model and estimated cost in the tooltip.
  if (cost && (cost.total_lines_added || cost.total_lines_removed || cost.total_duration_ms)) {
    const mins = Math.round((cost.total_duration_ms ?? 0) / 60000);
    const added = cost.total_lines_added ?? 0;
    const removed = cost.total_lines_removed ?? 0;
    const title = [
      model && t('dock.model', { model }),
      t('dock.linesAddedRemovedSession', { added, removed }),
      cost.total_cost_usd != null &&
        t('dock.estimatedCostApiPrices', { usd: Number(cost.total_cost_usd).toFixed(2) }),
    ]
      .filter(Boolean)
      .join('\n');
    out.push(
      el(
        html`<span title="${title}"><span class="add">+${added}</span> <span class="del">−${removed}</span> · ${fmtMinutes(mins)}</span>`,
      ),
    );
  }
  box.hidden = !out.length;
  box.replaceChildren(...out);
}

/* ---------- limits ---------- */

// If a limit (session or week) was nearly used up, it says so when it resets.
const limitSeen: Record<string, { at: number; high: boolean }> = {};

export function watchLimits(): void {
  const lim = ui().lastLimits.lim ?? {};
  const now = Date.now() / 1000;
  const windows: ['five_hour' | 'seven_day', string][] = [
    ['five_hour', t('dock.session')],
    ['seven_day', t('dock.week')],
  ];
  for (const [key, name] of windows) {
    const w = lim[key];
    const at = epoch(w?.resets_at);
    if (w && at > now)
      limitSeen[key] = {
        at,
        high: (limitSeen[key]?.at === at && limitSeen[key]?.high) || w.used_percentage >= 90,
      };
    const seen = limitSeen[key];
    if (seen?.high && now >= seen.at) {
      delete limitSeen[key];
      if (prefs().sound) beep();
      if (prefs().notify)
        void platform.notify('Brisa', t('dock.brisaLimitHasReset', { name })).catch(() => {});
    }
  }
}

export function initDock(): void {
  // Data arrives by event; this tick only updates "resets in…" and watches the limits.
  setInterval(() => {
    if (integ().usage && !document.hidden) {
      renderUsage();
      watchLimits();
    }
  }, 30000);
}
