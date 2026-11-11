/**
 * Month-by-month windows for SEF list endpoints (sales-invoice/ids, purchase-invoice/ids).
 *
 * Observed on production 12.11.2026: a longer range is silently cut to about the last month before dateTo
 * (Sep 1 – Oct 31 returned exactly the October ids; September ids appeared only with a September-only window).
 * The API spec does not document a limit, so lists are always queried one calendar month at a time.
 *
 * Pure: works on the wall-clock fields as written (no time-zone conversion); any zone suffix is kept as given.
 */

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

export const MAX_WINDOWS = 24;

interface WallClock {
  y: number;
  m: number; // 1–12
  d: number;
  hh: number;
  mm: number;
  ss: number;
  zone: string;
}

function parse(value: string, label: string, endOfDay: boolean): WallClock {
  const m = ISO.exec(value.trim());
  if (!m) throw new Error(`${label} must be an ISO date or date-time (e.g. 2026-11-01 or 2026-11-01T00:00:00), got "${value}"`);
  const [, y, mo, d, hh, mi, ss, zone] = m;
  const w: WallClock = {
    y: Number(y),
    m: Number(mo),
    d: Number(d),
    hh: hh === undefined ? (endOfDay ? 23 : 0) : Number(hh),
    mm: mi === undefined ? (endOfDay ? 59 : 0) : Number(mi),
    ss: ss === undefined ? (endOfDay && hh === undefined ? 59 : 0) : Number(ss),
    zone: zone ?? "",
  };
  if (w.m < 1 || w.m > 12 || w.d < 1 || w.d > daysIn(w.y, w.m) || w.hh > 23 || w.mm > 59 || w.ss > 59) {
    throw new Error(`${label} is not a valid date: "${value}"`);
  }
  return w;
}

function daysIn(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

const p2 = (n: number) => String(n).padStart(2, "0");
const fmt = (w: WallClock) => `${w.y}-${p2(w.m)}-${p2(w.d)}T${p2(w.hh)}:${p2(w.mm)}:${p2(w.ss)}${w.zone}`;
const key = (w: WallClock) => fmt({ ...w, zone: "" });

export interface Window {
  dateFrom: string;
  dateTo: string;
}

/** Splits [dateFrom, dateTo] into windows that never cross a calendar month. A date without time means the whole day. */
export function monthWindows(dateFrom: string, dateTo: string): Window[] {
  const from = parse(dateFrom, "dateFrom", false);
  const to = parse(dateTo, "dateTo", true);
  if (from.zone !== to.zone) throw new Error("dateFrom and dateTo must use the same time-zone suffix");
  if (key(from) > key(to)) throw new Error("dateFrom is after dateTo");

  const out: Window[] = [];
  let cur = from;
  for (;;) {
    const lastOfMonth: WallClock = { ...cur, d: daysIn(cur.y, cur.m), hh: 23, mm: 59, ss: 59 };
    const end = key(lastOfMonth) < key(to) ? lastOfMonth : to;
    out.push({ dateFrom: fmt(cur), dateTo: fmt(end) });
    if (end === to) break;
    if (out.length >= MAX_WINDOWS) {
      throw new Error(`Period is longer than ${MAX_WINDOWS} months; ask for a shorter period.`);
    }
    const nm = cur.m === 12 ? { y: cur.y + 1, m: 1 } : { y: cur.y, m: cur.m + 1 };
    cur = { ...cur, ...nm, d: 1, hh: 0, mm: 0, ss: 0 };
  }
  return out;
}
