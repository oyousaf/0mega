"use client";

import { useEffect, useState } from "react";
import { FiActivity, FiAlertTriangle, FiClock } from "react-icons/fi";
import { usePolling } from "@/hooks/usePolling";
import type { SystemStatus } from "@/types/api";

function countdown(ms: number) {
  if (ms <= 0) return "now";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  if (h < 48) return `${h}h ${mins % 60}m`;
  return `${Math.floor(h / 24)}d`;
}

function useNow(stepMs = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), stepMs);
    return () => clearInterval(id);
  }, [stepMs]);
  return now;
}

const HEALTH = {
  healthy: { label: "API healthy", dot: "bg-up", text: "text-up" },
  busy: { label: "API stuck", dot: "bg-warn", text: "text-warn" },
  throttled: { label: "API throttled", dot: "bg-down", text: "text-down" },
} as const;

export default function StatusPills() {
  const { data, error } = usePolling<SystemStatus>("/api/system/status", 15_000);
  const now = useNow();

  if (!data) {
    return (
      <div className="flex flex-wrap gap-2" aria-live="polite">
        <span className="rounded-full border border-line px-3 py-1.5 text-xs text-muted">
          {error ? `Status unavailable · ${error}` : "Loading sessions…"}
        </span>
      </div>
    );
  }

  const health = HEALTH[data.rateLimit.health];
  const t212 = data.rateLimit.buckets;
  const tightest = t212.length
    ? t212.reduce((a, b) => (a.remaining / a.limit <= b.remaining / b.limit ? a : b))
    : null;

  // London and the continental exchanges keep the same hours in UK time
  // (08:00–16:30) and change clocks on the same dates, so show them as one
  // pill unless they ever disagree.
  const uk = data.sessions.find((s) => s.id === "UK");
  const eu = data.sessions.find((s) => s.id === "EU");
  const mergeEurope = Boolean(uk && eu && uk.open === eu.open && uk.nextChangeAt === eu.nextChangeAt);
  const sessions = mergeEurope
    ? data.sessions
        .filter((s) => s.id !== "EU")
        .map((s) => (s.id === "UK" ? { ...s, label: "London & Europe" } : s))
    : data.sessions;
  const pillName = (id: string) => (mergeEurope && id === "UK" ? "UK/EU" : id);

  return (
    <ul className="flex flex-wrap items-center gap-2" aria-label="Market sessions and API status">
      {sessions.map((s) => {
        if (s.id === "CRYPTO" && data.crypto && !data.crypto.enabled) {
          return (
            <li
              key={s.id}
              className="flex min-h-9 items-center gap-2 rounded-full border border-line bg-white/3 px-3 text-xs"
              title="Crypto trading is paused"
            >
              <span className="size-2 rounded-full bg-muted/50" aria-hidden />
              <span className="font-semibold text-fg">{s.id}</span>
              <span className="text-muted">Paused</span>
            </li>
          );
        }
        const remaining = s.nextChangeAt ? s.nextChangeAt - now : null;
        return (
          <li
            key={s.id}
            className={`flex min-h-9 items-center gap-2 rounded-full border px-3 text-xs ${
              s.open ? "border-up/30 bg-up/8" : "border-line bg-white/3"
            }`}
            title={`${s.label} · ${s.ukWindow} UK time`}
          >
            <span className="relative flex size-2">
              <span className={`size-2 rounded-full ${s.open ? "bg-up motion-safe:animate-breathe" : "bg-muted/50"}`} />
            </span>
            <span className="font-semibold text-fg">{pillName(s.id)}</span>
            <span className={s.open ? "text-up" : "text-muted"}>{s.open ? "Open" : "Closed"}</span>
            {remaining !== null && (
              <span className="font-mono tabular-nums text-muted">
                {s.open ? "closes" : "opens"} {countdown(remaining)}
              </span>
            )}
          </li>
        );
      })}

      <li
        className="flex min-h-9 items-center gap-2 rounded-full border border-line bg-white/3 px-3 text-xs"
        title={
          data.rateLimit.health === "busy"
            ? t212
                .filter((b) => (b.oldestWaitMs ?? 0) > 0)
                .map((b) => `${b.key}: waiting ${Math.round((b.oldestWaitMs ?? 0) / 1000)}s, ${b.queued} queued`)
                .join(" · ")
            : tightest
            ? `Tightest bucket ${tightest.key}: ${tightest.remaining}/${tightest.limit} per ${tightest.periodSec}s`
            : "No Trading 212 requests yet"
        }
      >
        {data.rateLimit.health === "healthy" ? (
          <FiActivity aria-hidden className={health.text} />
        ) : (
          <FiAlertTriangle aria-hidden className={health.text} />
        )}
        <span className={`font-semibold ${health.text}`}>{health.label}</span>
        <span className="font-mono tabular-nums text-muted">
          TD {data.rateLimit.twelveData.used}/{data.rateLimit.twelveData.limit}
        </span>
      </li>

      <li className="flex min-h-9 items-center gap-2 rounded-full border border-gold/25 bg-gold/8 px-3 text-xs">
        <FiClock aria-hidden className="text-gold" />
        <span className="font-semibold text-gold">{data.broker.id}</span>
        {data.broker.simulated && <span className="text-muted">simulated</span>}
      </li>
    </ul>
  );
}
