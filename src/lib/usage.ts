// Claude usage from the statusLine: time left until a limit resets and meter levels. Pure.

/** Claude Code sends reset times as epoch seconds or as a date string. */
export const epoch = (v: number | string | undefined): number =>
  typeof v === 'number' ? v : v ? Date.parse(v) / 1000 : Number.NaN;

/** "2d 3h", "4h 10m", "25m" until `at` (epoch seconds). */
export function fmtLeft(at: number, now = Date.now()): string {
  const m = Math.max(0, Math.round((at * 1000 - now) / 60000));
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m}m`;
}

/** "1h 5m" or "12m" from minutes. */
export const fmtMinutes = (mins: number): string =>
  mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;

export const clampPct = (pct: number): number => Math.max(0, Math.min(100, Math.round(pct)));

/** Meter colour: hot from 85 %, warn from 60 %. */
export const meterLevel = (pct: number): '' | 'warn' | 'hot' => (pct >= 85 ? 'hot' : pct >= 60 ? 'warn' : '');

/** Text colour on top of an accent: dark on light colours, white on dark ones (relative luminance). */
export function textOn(hex: string, dark: string, light: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const lum = (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
  return lum > 0.55 ? dark : light;
}
