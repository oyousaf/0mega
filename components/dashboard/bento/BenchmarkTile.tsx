"use client";

import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import Tile, { Stat } from "@/components/bento/Tile";
import { usePolling } from "@/hooks/usePolling";
import type { BenchmarkPayload } from "@/lib/benchmark/benchmark";

const OMEGA = "var(--color-gold)";
const INDEX = "var(--color-region-us)";

const pct = (v: number | null, digits = 2) => (v === null ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)}%`);
const day = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** Omega's account against holding the MSCI World Islamic ETF from the same day */
export default function BenchmarkTile({ index, className = "lg:col-span-12" }: { index: number; className?: string }) {
  const { data, error } = usePolling<BenchmarkPayload>("/api/portfolio/benchmark", 60_000);

  const o = data?.omega.pct ?? null;
  const i = data?.index.pct ?? null;
  const gap = o !== null && i !== null ? o - i : null;
  const points = data?.points ?? [];
  const lastOmega = [...points].reverse().find((p) => p.omegaPct !== null);
  const lastIndex = [...points].reverse().find((p) => p.indexPct !== null);

  return (
    <Tile
      index={index}
      eyebrow={data?.baseline ? `Since the ${day(data.baseline)} close` : "Benchmark"}
      title={`Omega vs ${data?.label ?? "MSCI World Islamic"} (${data?.symbol ?? "ISWD"})`}
      className={className}
    >
      {!data ? (
        <p className="text-sm text-muted">{error ? `Unavailable · ${error}` : "Loading…"}</p>
      ) : (
        <div className="grid gap-5 lg:grid-cols-[minmax(0,16rem)_1fr]">
          <div className="grid grid-cols-3 gap-4 lg:grid-cols-1">
            <Stat
              label="Omega"
              value={pct(o)}
              tone={o === null ? "default" : o > 0 ? "up" : o < 0 ? "down" : "default"}
              hint={data.omega.value !== null ? `£${data.omega.value.toLocaleString("en-GB", { maximumFractionDigits: 0 })} from £${data.startValue.toLocaleString("en-GB")}` : "account value"}
            />
            <Stat
              label={`Holding ${data.symbol}`}
              value={pct(i)}
              tone={i === null ? "default" : i > 0 ? "up" : i < 0 ? "down" : "default"}
              hint={data.index.asOf ? `close ${day(data.index.asOf)}` : "no closes yet"}
            />
            <Stat
              label="Difference"
              value={gap === null ? "—" : `${gap > 0 ? "+" : gap < 0 ? "−" : ""}${Math.abs(gap).toFixed(2)} pts`}
              tone={gap === null ? "default" : gap > 0 ? "up" : gap < 0 ? "down" : "default"}
              hint={gap === null ? "needs both series" : gap >= 0 ? "Omega ahead" : "index ahead"}
            />
          </div>

          <div>
            <div className="h-56 sm:h-64" role="img" aria-label={`Percent change since ${data.baseline ?? "start"}: Omega ${pct(o)}, ${data.symbol} ${pct(i)}`}>
              {points.length < 2 ? (
                <div className="flex h-full items-center justify-center rounded-2xl border border-dashed border-line px-6 text-center text-sm text-muted">
                  The comparison fills in from tonight&apos;s close.
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={points} margin={{ top: 8, right: 56, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke="var(--color-line)" vertical={false} />
                    <XAxis
                      dataKey="date"
                      tickFormatter={day}
                      tick={{ fill: "var(--color-muted)", fontSize: 11 }}
                      stroke="var(--color-line)"
                      minTickGap={24}
                    />
                    <YAxis
                      tickFormatter={(v: number) => `${v.toFixed(1)}%`}
                      tick={{ fill: "var(--color-muted)", fontSize: 11 }}
                      stroke="var(--color-line)"
                      width={48}
                      domain={["auto", "auto"]}
                    />
                    <ReferenceLine y={0} stroke="var(--color-muted)" strokeDasharray="3 3" strokeOpacity={0.5} />
                    <Tooltip
                      cursor={{ stroke: "var(--color-muted)", strokeOpacity: 0.4 }}
                      contentStyle={{ background: "var(--color-panel-hi)", border: "1px solid var(--color-line)", borderRadius: 12, fontSize: 12, color: "var(--color-fg)" }}
                      labelStyle={{ color: "var(--color-muted)" }}
                      labelFormatter={(l) => day(String(l))}
                      formatter={(v, name) => [pct(Number(v)), name === "omegaPct" ? "Omega" : data.symbol]}
                    />
                    <Line
                      dataKey="indexPct"
                      stroke={INDEX}
                      strokeWidth={2}
                      dot={{ r: 4, strokeWidth: 2, stroke: "var(--color-panel)", fill: INDEX }}
                      activeDot={{ r: 5 }}
                      connectNulls
                      isAnimationActive={false}
                      label={(p: { x?: number | string; y?: number | string; index?: number }) =>
                        lastIndex && points[p.index ?? -1]?.date === lastIndex.date ? (
                          <text key="index-label" x={Number(p.x ?? 0) + 8} y={Number(p.y ?? 0) + 4} fill="var(--color-fg)" fontSize={11}>
                            {data.symbol}
                          </text>
                        ) : (
                          <g key={`index-${p.index}`} />
                        )
                      }
                    />
                    <Line
                      dataKey="omegaPct"
                      stroke={OMEGA}
                      strokeWidth={2}
                      dot={{ r: 4, strokeWidth: 2, stroke: "var(--color-panel)", fill: OMEGA }}
                      activeDot={{ r: 5 }}
                      connectNulls
                      isAnimationActive={false}
                      label={(p: { x?: number | string; y?: number | string; index?: number }) =>
                        lastOmega && points[p.index ?? -1]?.date === lastOmega.date ? (
                          <text key="omega-label" x={Number(p.x ?? 0) + 8} y={Number(p.y ?? 0) + 4} fill="var(--color-fg)" fontSize={11}>
                            Omega
                          </text>
                        ) : (
                          <g key={`omega-${p.index}`} />
                        )
                      }
                    />
                  </LineChart>
                </ResponsiveContainer>
              )}
            </div>
            <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-0.5 w-4 rounded-full bg-gold" aria-hidden /> Omega account value
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-0.5 w-4 rounded-full bg-region-us" aria-hidden /> {data.symbol}, held from the same day
              </span>
              <span>Both start at 0% on the last close before the first trade.</span>
            </p>
          </div>
        </div>
      )}
    </Tile>
  );
}
