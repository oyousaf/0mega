/**
 * Market sessions
 * -------------------------------------------------
 * Each session is evaluated in its exchange's own time zone, so the
 * DST-mismatch weeks (when the US and UK change clocks on different
 * Sundays) stay correct. In UK time the regular windows are:
 *
 *   UK      08:00–16:30
 *   EU      08:00–16:30  (09:00–17:30 CET)
 *   US      14:30–21:00  (09:30–16:00 ET; 13:30–20:00 during DST gaps)
 *   CRYPTO  24/7
 *
 * Exchange holidays come from Trading 212's working schedules when the
 * resolver has loaded them (see instrumentResolver.isScheduleOpen).
 */

export type SessionId = "UK" | "EU" | "US" | "CRYPTO";

type SessionDef = {
  id: SessionId;
  label: string;
  timeZone: string;
  open: [number, number];
  close: [number, number];
  alwaysOpen?: boolean;
};

export const SESSION_DEFS: Record<SessionId, SessionDef> = {
  UK: { id: "UK", label: "London", timeZone: "Europe/London", open: [8, 0], close: [16, 30] },
  EU: { id: "EU", label: "Europe", timeZone: "Europe/Berlin", open: [9, 0], close: [17, 30] },
  US: { id: "US", label: "New York", timeZone: "America/New_York", open: [9, 30], close: [16, 0] },
  CRYPTO: { id: "CRYPTO", label: "Crypto", timeZone: "UTC", open: [0, 0], close: [24, 0], alwaysOpen: true },
};

export const SESSION_IDS: readonly SessionId[] = ["UK", "EU", "US", "CRYPTO"];

export type SessionStatus = {
  id: SessionId;
  label: string;
  open: boolean;
  /** Epoch ms of the next state change, null for 24/7 */
  nextChangeAt: number | null;
  /** Today's regular window expressed in UK time, e.g. "14:30–21:00" */
  ukWindow: string;
};

/* -------------------------------------------------
   Time-zone helpers (no dependencies)
-------------------------------------------------- */

type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string) {
  let f = formatterCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    formatterCache.set(timeZone, f);
  }
  return f;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function zonedParts(ms: number, timeZone: string): ZonedParts {
  const parts = formatter(timeZone).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "0";

  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
    weekday: WEEKDAYS.indexOf(get("weekday")),
  };
}

function tzOffsetMs(ms: number, timeZone: string) {
  const p = zonedParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - Math.floor(ms / 60_000) * 60_000;
}

/** Wall-clock time in `timeZone` → epoch ms */
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - tzOffsetMs(guess, timeZone);
  return guess - tzOffsetMs(first, timeZone);
}

function ukClock(ms: number) {
  const p = zonedParts(ms, "Europe/London");
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/* -------------------------------------------------
   Session evaluation
-------------------------------------------------- */

function windowFor(def: SessionDef, p: Pick<ZonedParts, "year" | "month" | "day">) {
  return {
    openMs: zonedTimeToUtc(p.year, p.month, p.day, def.open[0], def.open[1], def.timeZone),
    closeMs: zonedTimeToUtc(p.year, p.month, p.day, def.close[0], def.close[1], def.timeZone),
  };
}

function isWeekday(weekday: number) {
  return weekday >= 1 && weekday <= 5;
}

export function getSessionStatus(id: SessionId, now = Date.now()): SessionStatus {
  const def = SESSION_DEFS[id];

  if (def.alwaysOpen) {
    return { id, label: def.label, open: true, nextChangeAt: null, ukWindow: "24/7" };
  }

  const today = zonedParts(now, def.timeZone);
  const { openMs, closeMs } = windowFor(def, today);
  const ukWindow = `${ukClock(openMs)}–${ukClock(closeMs)}`;

  if (isWeekday(today.weekday) && now >= openMs && now < closeMs) {
    return { id, label: def.label, open: true, nextChangeAt: closeMs, ukWindow };
  }

  if (isWeekday(today.weekday) && now < openMs) {
    return { id, label: def.label, open: false, nextChangeAt: openMs, ukWindow };
  }

  // Walk forward to the next weekday's open (noon steps avoid DST edges).
  let probe = zonedTimeToUtc(today.year, today.month, today.day, 12, 0, def.timeZone);
  for (let i = 0; i < 7; i++) {
    probe += 24 * 60 * 60_000;
    const p = zonedParts(probe, def.timeZone);
    if (isWeekday(p.weekday)) {
      return {
        id,
        label: def.label,
        open: false,
        nextChangeAt: windowFor(def, p).openMs,
        ukWindow,
      };
    }
  }

  return { id, label: def.label, open: false, nextChangeAt: null, ukWindow };
}

export function getAllSessions(now = Date.now()): SessionStatus[] {
  return SESSION_IDS.map((id) => getSessionStatus(id, now));
}

export function isSessionOpen(id: SessionId, now = Date.now()) {
  return getSessionStatus(id, now).open;
}

/**
 * Open only when the clock and the broker both agree. The broker's schedule
 * can close a session the clock thinks is open (holidays, half days), but
 * can never open one outside the regular window. null means the broker
 * doesn't know, which leaves the clock to decide.
 */
export function bothSayOpen(brokerOpen: boolean | null, id: SessionId, now = Date.now()) {
  return brokerOpen !== false && isSessionOpen(id, now);
}
