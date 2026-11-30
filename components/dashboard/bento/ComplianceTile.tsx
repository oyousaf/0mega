"use client";

import { FiAlertTriangle, FiCheckCircle, FiShield } from "react-icons/fi";
import Tile, { Stat } from "@/components/bento/Tile";
import { usePolling } from "@/hooks/usePolling";
import type { CompliancePayload } from "@/types/api";
import { REGION_COLORS, REGION_LABELS } from "@/components/three/Allocation3D";

function fmtMoney(amount: number, currency: string) {
  try {
    return new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

const REASONS: Record<string, string> = {
  NOT_WHITELISTED: "Not on whitelist",
  NO_LONG_HOLDING: "Short blocked: no holding",
  LEVERAGE_FORBIDDEN: "Leverage blocked",
  NO_SPOT_CRYPTO_ADAPTER: "No spot crypto adapter",
  INSTRUMENT_UNRESOLVED: "Not offered by broker",
};

function reasonLabel(raw: string) {
  const key = raw.split(" ")[0];
  if (REASONS[key]) return REASONS[key];
  if (key.startsWith("SESSION_CLOSED")) return `Session closed (${key.split("_").pop()})`;
  if (key.startsWith("INSUFFICIENT_SETTLED_CASH")) return "Insufficient settled cash";
  if (key.startsWith("SELL_EXCEEDS_HOLDINGS")) return "Sell above holdings";
  return key.replace(/_/g, " ").toLowerCase();
}

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** Latest AAOIFI ratio screen: what fails, what is close to a limit */
function RatioScreen({ screen }: { screen: CompliancePayload["ratioScreen"] }) {
  if (!screen) {
    return <p className="text-xs text-muted">No ratio screen yet. Run <code className="font-mono">npm run screen</code>.</p>;
  }
  return (
    <div className="space-y-1.5 rounded-xl border border-line p-3 text-xs" aria-label="AAOIFI ratio screen">
      <p className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="font-medium text-fg">Ratio screen · {day(screen.ranAt)}</span>
        <span className="font-mono tabular-nums text-muted">
          <span className="text-up">{screen.pass} pass</span>
          {" · "}
          <span className={screen.near.length ? "text-warn" : undefined}>{screen.near.length} near</span>
          {" · "}
          <span className={screen.fail.length ? "text-down" : undefined}>{screen.fail.length} fail</span>
        </span>
      </p>
      {screen.alerts.map((a) => (
        <p key={a} className="flex items-start gap-1.5 text-down">
          <FiAlertTriangle aria-hidden className="mt-0.5 shrink-0" /> {a}
        </p>
      ))}
      {screen.fail.map((f) => (
        <p key={f.symbol} className="text-muted">
          <span className="text-fg">{f.symbol}</span> {f.flags.join(", ")} · {f.enabled ? <span className="text-down">still enabled</span> : "sell-only"}
        </p>
      ))}
      {screen.near.length > 0 && (
        <p className="text-muted">
          Near a limit: {screen.near.map((n) => `${n.symbol} (${n.flags.join(", ")})`).join(" · ")}
        </p>
      )}
      {screen.noData.length > 0 && <p className="text-muted">No data: {screen.noData.join(", ")}</p>}
    </div>
  );
}

export default function ComplianceTile({ index, className = "lg:col-span-7" }: { index: number; className?: string }) {
  const { data, error } = usePolling<CompliancePayload>("/api/compliance", 60_000);

  if (!data) {
    return (
      <Tile index={index} eyebrow="Shariah" title="Halaal compliance & purification" className={className}>
        <p className="text-sm text-muted">{error ? `Unavailable · ${error}` : "Loading…"}</p>
      </Tile>
    );
  }

  const { screening, ratioScreen, whitelist, guard, purification } = data;
  const unresolvedCount = whitelist.regions.reduce((n, r) => n + r.unresolved.length, 0);

  return (
    <Tile
      index={index}
      eyebrow={screening.standard}
      title="Halaal compliance & purification"
      className={className}
      actions={
        screening.overdue ? (
          <span className="flex items-center gap-1.5 rounded-full border border-warn/40 bg-warn/10 px-3 py-1 text-xs font-medium text-warn">
            <FiAlertTriangle aria-hidden /> Re-screen overdue
          </span>
        ) : (
          <span className="flex items-center gap-1.5 rounded-full border border-up/30 bg-up/10 px-3 py-1 text-xs font-medium text-up">
            <FiCheckCircle aria-hidden /> Screen current
          </span>
        )
      }
    >
      <div className="grid gap-5 md:grid-cols-2">
        {/* Whitelist + guardrails */}
        <div className="space-y-4">
          <div className="grid grid-cols-3 gap-3">
            <Stat label="Whitelisted" value={`${whitelist.enabled}/${whitelist.total}`} hint={`review ${new Date(screening.reviewDue).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`} />
            <Stat label="Orders passed" value={guard.passed} tone="up" />
            <Stat label="Blocked" value={guard.blocked} tone={guard.blocked ? "warn" : "default"} />
          </div>

          <ul className="space-y-1.5" aria-label="Whitelist by region">
            {whitelist.regions.map((r) => (
              <li key={r.region} className="flex items-center gap-3 text-xs">
                <span className="flex w-16 items-center gap-2 text-fg">
                  <span className="size-2 rounded-xs" style={{ background: REGION_COLORS[r.region] }} aria-hidden />
                  {REGION_LABELS[r.region]}
                </span>
                <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/6">
                  <span
                    className="block h-full rounded-full"
                    style={{
                      width: `${r.total ? (r.enabled / r.total) * 100 : 0}%`,
                      background: REGION_COLORS[r.region],
                    }}
                  />
                </span>
                <span className="w-24 text-right font-mono tabular-nums text-muted">
                  {r.enabled}/{r.total}
                  {r.unresolved.length > 0 && <span className="text-warn"> · {r.unresolved.length}✕</span>}
                </span>
              </li>
            ))}
          </ul>

          <p className="flex items-start gap-2 text-xs text-muted">
            <FiShield aria-hidden className="mt-0.5 shrink-0 text-gold" />
            <span>
              Spot 1× only. No leverage or margin, buys need settled cash, and sells can only reduce a long.
              {unresolvedCount > 0 && ` ${unresolvedCount} entries aren't offered by the broker.`}
              {!whitelist.resolverReady && " Broker instrument map not loaded."}
            </span>
          </p>

          <RatioScreen screen={ratioScreen} />

          {guard.recent.length > 0 && (
            <ul className="space-y-1 text-xs" aria-label="Recently blocked orders">
              {guard.recent.slice(0, 4).map((g) => (
                <li key={`${g.at}-${g.symbol}`} className="flex justify-between gap-3">
                  <span className="text-fg">
                    {g.side} {g.symbol}
                  </span>
                  <span className="truncate text-warn">{reasonLabel(g.reason)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Purification */}
        <div className="space-y-4 rounded-2xl border border-line bg-black/20 p-4">
          <div className="flex items-baseline justify-between gap-3">
            <h3 className="text-xs font-medium uppercase tracking-[0.18em] text-muted">
              Purification {purification.year}
            </h3>
            <span className="font-mono text-xs tabular-nums text-muted">default {purification.defaultPct}%</span>
          </div>

          {purification.totals.length === 0 ? (
            <p className="text-sm text-muted">
              {purification.sync.configured
                ? "No dividends recorded this year."
                : "Connect Trading 212 to log dividends automatically."}
            </p>
          ) : (
            <div className="space-y-2">
              {purification.totals.map((t) => (
                <div key={t.currency} className="flex items-end justify-between gap-3">
                  <div>
                    <p className="text-xs text-muted">Owed to charity</p>
                    <p className="font-mono text-2xl font-semibold tabular-nums text-gold">{fmtMoney(t.purify, t.currency)}</p>
                  </div>
                  <p className="text-right text-xs text-muted">
                    of <span className="font-mono tabular-nums text-fg">{fmtMoney(t.received, t.currency)}</span>
                    <br />
                    received
                  </p>
                </div>
              ))}
            </div>
          )}

          {purification.recent.length > 0 && (
            <table className="w-full text-xs">
              <caption className="sr-only">Recent dividend payouts</caption>
              <thead className="text-muted">
                <tr>
                  <th scope="col" className="pb-1 text-left font-medium">Paid</th>
                  <th scope="col" className="pb-1 text-left font-medium">Asset</th>
                  <th scope="col" className="pb-1 text-right font-medium">Dividend</th>
                  <th scope="col" className="pb-1 text-right font-medium">Purify</th>
                </tr>
              </thead>
              <tbody className="font-mono tabular-nums">
                {purification.recent.slice(0, 5).map((r) => (
                  <tr key={r.reference} className="border-t border-line">
                    <td className="py-1 text-muted">{r.paidOn.slice(0, 10)}</td>
                    <td className="py-1 font-sans text-fg">{r.symbol}</td>
                    <td className="py-1 text-right text-fg">{fmtMoney(r.amount, r.currency)}</td>
                    <td className="py-1 text-right text-gold">
                      {fmtMoney(r.purificationAmount, r.currency)}
                      <span className="text-muted"> {r.purificationPct}%</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <p className="text-[0.7rem] text-muted">
            {purification.sync.lastSyncAt
              ? `Synced ${new Date(purification.sync.lastSyncAt).toLocaleString("en-GB")}`
              : purification.sync.configured
                ? "First sync runs shortly after start-up"
                : "Tracker idle"}
            {purification.sync.lastError && <span className="text-down"> · {purification.sync.lastError}</span>}
            {" · CSV in data/purification"}
          </p>
        </div>
      </div>
    </Tile>
  );
}
