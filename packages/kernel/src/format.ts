/**
 * Formatters shared by adapters, UIs, fact sheets, and alert templates, so a value is written the
 * same way wherever it is shown or spoken. The fact guard compares these strings exactly.
 */

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB"] as const;

/** 97.345 -> "97.3%" */
export function formatPercent(x: number): string {
  return `${x.toFixed(1)}%`;
}

/** 536870912 -> "512.0 MiB" */
export function formatBytes(bytes: number): string {
  const sign = bytes < 0 ? "-" : "";
  let value = Math.abs(bytes);
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  if (Number(value.toFixed(1)) >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${sign}${value.toFixed(1)} ${BYTE_UNITS[unit]}`;
}

/** Fixed-decimal number with a unit suffix: `formatUnit("°C")(31.27)` -> "31.3°C". */
export function formatUnit(unit: string, digits = 1, separator = ""): (x: number) => string {
  return (x) => `${x.toFixed(digits)}${separator}${unit}`;
}

/** 30000 -> "30 s", 150000 -> "2.5 min", 7200000 -> "2 h" */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 120) return `${s} s`;
  const min = s / 60;
  if (min < 120) return `${trim(min)} min`;
  return `${trim(min / 60)} h`;
}

/** Epoch ms -> "14:03:07" (UTC). Avoids ISO dates, whose digits the fact guard would split oddly. */
export function formatTime(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19);
}

export function usagePercent(used: number, total: number): number {
  return total > 0 ? (used / total) * 100 : 0;
}

function trim(x: number): string {
  return Number.isInteger(x) ? String(x) : x.toFixed(1);
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const WORD = /\S+/g;

export function countWords(text: string): number {
  return text.match(WORD)?.length ?? 0;
}

/** Keeps the first `maxWords` words with their original spacing. */
export function limitWords(text: string, maxWords: number): string {
  let seen = 0;
  for (const match of text.matchAll(WORD)) {
    seen++;
    if (seen === maxWords) {
      const end = match.index + match[0].length;
      return /\S/.test(text.slice(end)) ? text.slice(0, end) : text;
    }
  }
  return text;
}
