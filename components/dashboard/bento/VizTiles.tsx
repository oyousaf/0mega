"use client";

import dynamic from "next/dynamic";
import { useMemo, useState, useSyncExternalStore } from "react";
import Tile, { SegmentedToggle, Stat } from "@/components/bento/Tile";
import { usePolling } from "@/hooks/usePolling";
import { useDashboard } from "@/hooks/useDashboard";
import type { AllocationPayload, SurfacePayload } from "@/types/api";
import { REGION_COLORS, REGION_LABELS } from "@/components/three/Allocation3D";
import { RAMP_CSS } from "@/components/three/Surface3D";
import { fmtPnL } from "@/lib/format";

const Equity3D = dynamic(() => import("@/components/three/Equity3D"), { ssr: false, loading: () => <CanvasSkeleton /> });
const Allocation3D = dynamic(() => import("@/components/three/Allocation3D"), { ssr: false, loading: () => <CanvasSkeleton /> });
const Surface3D = dynamic(() => import("@/components/three/Surface3D"), { ssr: false, loading: () => <CanvasSkeleton /> });
const PerformanceChart = dynamic(() => import("@/components/charts/PerformanceChart"), { ssr: false });

function CanvasSkeleton() {
  return <div className="h-full w-full animate-pulse rounded-2xl bg-white/3" />;
}

function subscribeNoop() {
  return () => undefined;
}

let webglCache: boolean | null = null;
function webglSupported() {
  if (webglCache !== null) return webglCache;
  try {
    const c = document.createElement("canvas");
    webglCache = Boolean(c.getContext("webgl2") ?? c.getContext("webgl"));
  } catch {
    webglCache = false;
  }
  return webglCache;
}

/** false on the server and when WebGL is unavailable */
function useWebGL() {
  return useSyncExternalStore(subscribeNoop, webglSupported, () => false);
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full min-h-40 items-center justify-center rounded-2xl border border-dashed border-line px-6 text-center text-sm text-muted">
      {children}
    </div>
  );
}

const money = (currency: string) => (v: number) =>
  new Intl.NumberFormat("en-GB", { style: "currency", currency, maximumFractionDigits: 0 }).format(v);

/* -------------------------------------------------
   Equity curve
-------------------------------------------------- */

export function EquityTile({ index, className = "lg:col-span-8" }: { index: number; className?: string }) {
  const dashboard = useDashboard(15_000);
  const webgl = useWebGL();
  const [view, setView] = useState<"3d" | "2d">("3d");

  const curve = useMemo(() => dashboard?.equityCurve ?? [], [dashboard?.equityCurve]);
  const points = useMemo(
    () => curve.map((e) => ({ t: e.closed_at, equity: Number(e.equity), drawdown: Number(e.drawdown ?? 0) })),
    [curve],
  );

  const balance = Number(dashboard?.account?.balance ?? 0);
  const live = dashboard?.account?.live ?? null;
  const pnlToday = Number(dashboard?.engine?.pnlToday ?? 0);
  const weekly = Number(dashboard?.pnlSummary?.weekly ?? 0);
  const maxDd = points.reduce((m, p) => Math.min(m, p.drawdown), 0);
  const show3d = webgl && view === "3d" && points.length >= 2;

  return (
    <Tile
      index={index}
      eyebrow="Live analytics"
      title="Equity curve"
      className={className}
      actions={
        <SegmentedToggle
          label="Equity chart view"
          value={view}
          onChange={setView}
          options={[
            { value: "3d", label: "3D" },
            { value: "2d", label: "2D" },
          ]}
        />
      }
    >
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Stat
          label="Account value"
          value={fmtPnL(live ? live.totalValue : balance)}
          tone="gold"
          hint={live ? `live from broker · cash ${fmtPnL(live.cash)}` : "starting balance + closed trades"}
        />
        <Stat label="Realised today" value={fmtPnL(pnlToday)} tone={pnlToday > 0 ? "up" : pnlToday < 0 ? "down" : "default"} />
        <Stat label="7 days" value={fmtPnL(weekly)} tone={weekly > 0 ? "up" : weekly < 0 ? "down" : "default"} />
        <Stat label="Max drawdown" value={`${Math.abs(maxDd).toFixed(2)}%`} tone={maxDd < -2 ? "down" : "default"} />
      </div>

      <div className="mt-4 h-72 sm:h-96" role="img" aria-label={`Equity over ${points.length} closed trades; ribbon is equity, red bars behind are drawdown`}>
        {points.length < 2 ? (
          <Empty>The curve appears after two closed trades.</Empty>
        ) : show3d ? (
          <Equity3D points={points} />
        ) : (
          <PerformanceChart data={points.map((p) => ({ date: p.t, cumulative: p.equity }))} />
        )}
      </div>
      {show3d && (
        <p className="mt-2 text-xs text-muted">
          <span className="mr-3 inline-flex items-center gap-1.5">
            <span className="h-0.5 w-4 rounded-full bg-gold" aria-hidden /> Equity
          </span>
          <span className="mr-3 inline-flex items-center gap-1.5">
            <span className="size-2 rounded-xs bg-down" aria-hidden /> Drawdown
          </span>
          Drag to orbit · hover for values
        </p>
      )}
    </Tile>
  );
}

/* -------------------------------------------------
   Allocation by region
-------------------------------------------------- */

export function AllocationTile({ index, className = "lg:col-span-5" }: { index: number; className?: string }) {
  const { data, error } = usePolling<AllocationPayload>("/api/portfolio/allocation", 30_000);
  const webgl = useWebGL();
  const fmt = money(data?.currency ?? "GBP");
  const total = data?.regions.reduce((s, r) => s + r.value, 0) ?? 0;

  return (
    <Tile index={index} eyebrow={data ? data.broker : "Portfolio"} title="Allocation by region" className={className}>
      {!data ? (
        <Empty>{error ? `Allocation unavailable · ${error}` : "Loading positions…"}</Empty>
      ) : (
        <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
          <div className="h-60">
            {total <= 0 ? (
              <Empty>No spot holdings yet. Cash {fmt(data.cash)}.</Empty>
            ) : webgl ? (
              <Allocation3D slices={data.regions} money={fmt} />
            ) : (
              <Empty>3D view needs WebGL; values are listed alongside.</Empty>
            )}
          </div>
          <ul className="grid content-center gap-2 text-sm" aria-label="Allocation values">
            {data.regions.map((r) => (
              <li key={r.region} className="flex items-center justify-between gap-6">
                <span className="flex items-center gap-2 text-fg">
                  <span className="size-2.5 rounded-xs" style={{ background: REGION_COLORS[r.region] }} aria-hidden />
                  {REGION_LABELS[r.region]}
                </span>
                <span className="font-mono tabular-nums text-muted">
                  {total > 0 ? `${((r.value / total) * 100).toFixed(1)}%` : "—"}
                </span>
              </li>
            ))}
            <li className="mt-1 flex items-center justify-between gap-6 border-t border-line pt-2">
              <span className="text-muted">Cash</span>
              <span className="font-mono tabular-nums text-fg">{fmt(data.cash)}</span>
            </li>
          </ul>
        </div>
      )}
    </Tile>
  );
}

/* -------------------------------------------------
   Volatility / momentum surface
-------------------------------------------------- */

const WINDOW_LABELS: Record<number, string> = { 5: "1W", 10: "2W", 21: "1M", 63: "3M", 126: "6M" };

export function SurfaceTile({ index, className = "lg:col-span-12" }: { index: number; className?: string }) {
  const { data, error } = usePolling<SurfacePayload>("/api/analytics/surface", 60_000);
  const webgl = useWebGL();
  const [view, setView] = useState<"3d" | "table">("3d");
  const labels = data?.windows.map((w) => WINDOW_LABELS[w] ?? `${w}d`) ?? [];
  const ready = data && data.assets.length >= 2;

  return (
    <Tile
      index={index}
      eyebrow={data ? `${data.coverage.withData}/${data.coverage.universe} whitelisted assets` : "Whitelist"}
      title="Momentum × volatility surface"
      className={className}
      actions={
        <SegmentedToggle
          label="Surface view"
          value={view}
          onChange={setView}
          options={[
            { value: "3d", label: "3D" },
            { value: "table", label: "Table" },
          ]}
        />
      }
    >
      {!ready ? (
        <Empty>
          {error
            ? `Surface unavailable · ${error}`
            : "Warming daily history within the Twelve Data budget. Assets fill in a few per minute."}
        </Empty>
      ) : view === "3d" && webgl ? (
        <>
          <div className="h-112" role="img" aria-label="Height is momentum over each lookback; colour is annualised volatility">
            <Surface3D data={data} windowLabels={labels} />
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-muted">
            <span>Height: return over lookback</span>
            <span className="flex items-center gap-2">
              Volatility
              <span className="h-2 w-28 rounded-full" style={{ background: RAMP_CSS }} aria-hidden />
              <span>calm → volatile</span>
            </span>
            <span>Drag to orbit · scroll to zoom · hover a vertex</span>
          </div>
        </>
      ) : (
        <div className="max-h-112 overflow-auto rounded-2xl border border-line">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Momentum and volatility by asset and lookback</caption>
            <thead className="sticky top-0 bg-panel text-muted">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">Asset</th>
                {labels.map((l) => (
                  <th key={l} scope="col" className="px-3 py-2 text-right font-medium">{l} mom / vol</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.assets.map((a) => (
                <tr key={a.symbol} className="border-t border-line">
                  <th scope="row" className="px-3 py-1.5 font-semibold text-fg">
                    {a.symbol} <span className="font-normal text-muted">{a.region}</span>
                  </th>
                  {a.cells.map((c) => (
                    <td key={c.window} className="px-3 py-1.5 text-right font-mono tabular-nums">
                      <span className={c.momentum === null ? "text-muted" : c.momentum >= 0 ? "text-up" : "text-down"}>
                        {c.momentum === null ? "—" : `${c.momentum >= 0 ? "+" : ""}${c.momentum.toFixed(1)}%`}
                      </span>
                      <span className="text-muted"> / {c.volatility === null ? "—" : c.volatility.toFixed(0)}</span>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Tile>
  );
}
