"use client";

import { FiAlertTriangle, FiEyeOff } from "react-icons/fi";
import Tile, { Stat } from "@/components/bento/Tile";
import { usePolling } from "@/hooks/usePolling";
import type { KronosPayload } from "@/types/api";

const pct = (v: number | null, digits = 1) => (v === null ? "—" : `${(v * 100).toFixed(digits)}%`);
const bps = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)} bp`;
const time = new Intl.DateTimeFormat("en-GB", { timeStyle: "short", timeZone: "Europe/London" });

function ShadowPill() {
  return (
    <span className="flex items-center gap-1.5 rounded-full border border-line bg-white/4 px-3 py-1 text-xs font-medium text-muted">
      <FiEyeOff aria-hidden /> Shadow · not trading
    </span>
  );
}

/** Kronos forecasts logged beside the engine and scored against outcomes */
export default function KronosTile({ index, className = "" }: { index: number; className?: string }) {
  const { data, error } = usePolling<KronosPayload>("/api/shadow/kronos", 30_000);
  const frame = { index, eyebrow: "Shadow model", title: "Kronos forecasts", className };

  if (!data) {
    return (
      <Tile {...frame} actions={<ShadowPill />}>
        <p className="text-sm text-muted">{error ? `Unavailable · ${error}` : "Loading…"}</p>
      </Tile>
    );
  }

  if (!data.enabled) {
    return (
      <Tile {...frame} actions={<ShadowPill />}>
        <p className="text-sm text-muted">
          Off. Run the sidecar in <code className="font-mono text-fg">kronos/</code> and set{" "}
          <code className="font-mono text-fg">KRONOS_URL</code> to log forecasts. They are scored here and never
          reach the engine.
        </p>
      </Tile>
    );
  }

  const { overall: o, sidecar, latest, config } = data;
  const offline = Boolean(
    sidecar.lastErrorAt && (!sidecar.lastOkAt || sidecar.lastErrorAt > sidecar.lastOkAt),
  );
  const significant = o.zScore !== null && Math.abs(o.zScore) >= 1.96;
  const enough = o.resolved >= 30;
  const skill = o.maeBps !== null && o.naiveMaeBps ? 1 - o.maeBps / o.naiveMaeBps : null;

  return (
    <Tile
      {...frame}
      actions={
        offline ? (
          <span
            className="flex items-center gap-1.5 rounded-full border border-warn/40 bg-warn/10 px-3 py-1 text-xs font-medium text-warn"
            title={sidecar.lastError ?? undefined}
          >
            <FiAlertTriangle aria-hidden /> Sidecar unreachable
          </span>
        ) : (
          <ShadowPill />
        )
      }
    >
      <div className="grid grid-cols-2 gap-4">
        <Stat
          label="Direction hit rate"
          value={pct(o.hitRate)}
          tone={significant && o.hitRate !== null ? (o.hitRate > 0.5 ? "up" : "down") : "default"}
          hint={
            o.resolved === 0
              ? "no scored forecasts yet"
              : `n=${o.resolved} · ${significant && o.zScore !== null ? `z=${o.zScore.toFixed(1)}` : "within coin-flip noise"}`
          }
        />
        <Stat
          label="Brier score"
          value={o.brier === null ? "—" : o.brier.toFixed(3)}
          tone={o.brier !== null && enough ? (o.brier < 0.25 ? "up" : "down") : "default"}
          hint="coin flip 0.250 · lower is better"
        />
        <Stat
          label="Error vs no-change"
          value={skill === null ? "—" : `${skill >= 0 ? "+" : ""}${(skill * 100).toFixed(1)}%`}
          tone={skill !== null && enough ? (skill > 0 ? "up" : "down") : "default"}
          hint={
            o.maeBps === null || o.naiveMaeBps === null
              ? "mean abs error"
              : `${o.maeBps.toFixed(1)} vs ${o.naiveMaeBps.toFixed(1)} bp`
          }
        />
        <Stat label="80% band coverage" value={pct(o.coverage80, 0)} hint="calibrated ≈ 80%" />
      </div>

      {latest.length > 0 && (
        <ul className="mt-4 space-y-2" aria-label="Latest forecast per symbol">
          {latest.map((f) => (
            <li key={f.symbol} className="rounded-2xl border border-line bg-white/3 px-3 py-2">
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span className="font-semibold text-fg">{f.symbol}</span>
                <span className="font-mono tabular-nums text-muted">
                  {config.horizonBars} bars → {time.format(new Date(f.targetTs))} UK
                </span>
              </div>
              <div className="mt-1.5 flex items-center gap-3">
                <div
                  className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-white/6"
                  role="meter"
                  aria-label={`${f.symbol} probability of an up move`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(f.probUp * 100)}
                >
                  <div className="h-full rounded-full bg-gold" style={{ width: `${f.probUp * 100}%` }} />
                  <div className="absolute inset-y-0 left-1/2 w-px bg-fg/50" aria-hidden />
                </div>
                <span className="w-24 text-right font-mono text-xs tabular-nums text-fg">
                  P(up) {Math.round(f.probUp * 100)}%
                </span>
              </div>
              <p className="mt-1 font-mono text-[0.7rem] tabular-nums text-muted">
                Expected {bps(f.expectedReturnBps)} · 80% band {bps(f.bandBps[0])} to {bps(f.bandBps[1])}
              </p>
            </li>
          ))}
        </ul>
      )}

      <p className="mt-3 text-[0.7rem] text-muted">
        {data.pending} pending · {data.expired} expired · {config.samples} sample paths
        {sidecar.lastLatencyMs !== null && ` · ${(sidecar.lastLatencyMs / 1000).toFixed(1)} s inference`}
      </p>
    </Tile>
  );
}
