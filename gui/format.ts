/**
 * Number and date formatting through the host's I18n service, so values follow the
 * interface language exactly as the app writes them.
 */

type I18nLike = {
  Number(value: number, format?: NumberFormat): string;
  Date(ms: number, style: DateStyle): string;
};

/**
 * Compact token counts with uppercase suffixes: 1.03B, 158.8M, 4.5K, 812.
 * Done by hand because the host's compact notation renders lowercase suffixes.
 */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "0";
  const abs = Math.abs(value);
  const scaled = (n: number, digits: number) => {
    const text = n.toFixed(digits);
    return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
  };
  if (abs >= 1e9) return `${scaled(value / 1e9, 2)}B`;
  if (abs >= 1e6) return `${scaled(value / 1e6, 1)}M`;
  if (abs >= 1e3) return `${scaled(value / 1e3, 1)}K`;
  return String(Math.round(value));
}

export function formatCount(I18n: I18nLike, value: number): string {
  return I18n.Number(value);
}

/** The Console's cost, in micro-cents ($1 = 100,000,000). */
export function formatCost(I18n: I18nLike, microCents: number): string {
  const dollars = microCents / 100_000_000;
  const digits = Math.abs(dollars) >= 1 ? 2 : 4;
  return I18n.Number(dollars, { style: "currency", currency: "USD", maxFraction: digits });
}

/** "2026-11-18" as a short local date. */
export function formatDay(I18n: I18nLike, date: string): string {
  const ms = dayMs(date);
  return ms === undefined ? date : I18n.Date(ms, "monthDay");
}

/** The Console day ("2026-11-18") as a local timestamp, or undefined when malformed. */
export function dayMs(date: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return undefined;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
}

/** A span as "2h 14m", "3d 4h" or "45m". */
export function formatSpan(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return "<1m";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
  return `${rest}m`;
}

/** How long until an ISO timestamp: "2h 14m", or "now" once it has passed. */
export function formatUntil(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const diff = at - now;
  return diff <= 0 ? "now" : formatSpan(diff);
}
