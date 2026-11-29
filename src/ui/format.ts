import type { SetEntry } from '../core/model';

export const num = (n: number): string => (Math.round(n * 10) / 10).toString();
export const fmtSet = (s: SetEntry): string => `${num(s.w)}×${s.r}`;
export const fmtDate = (iso: string): string =>
  new Date(iso).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (str: unknown): string => String(str).replace(/[&<>"']/g, (c) => ESC[c] ?? c);
