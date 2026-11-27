"use client";

import { motion } from "motion/react";

type Props = {
  title?: string;
  eyebrow?: string;
  actions?: React.ReactNode;
  className?: string;
  bodyClassName?: string;
  children: React.ReactNode;
  index?: number;
  as?: "section" | "article";
};

/** Glass bento tile with a short staggered lift-in */
export default function Tile({
  title,
  eyebrow,
  actions,
  className = "",
  bodyClassName = "",
  children,
  index = 0,
  as = "section",
}: Props) {
  const Component = as === "article" ? motion.article : motion.section;
  const headingId = title ? `tile-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}` : undefined;

  return (
    <Component
      initial={{ opacity: 0, y: 14, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.45, delay: Math.min(index, 10) * 0.045, ease: [0.22, 1, 0.36, 1] }}
      aria-labelledby={headingId}
      className={`glass relative flex min-w-0 flex-col overflow-hidden rounded-3xl ${className}`}
    >
      {(title || actions) && (
        <header className="flex items-start justify-between gap-3 px-5 pt-4">
          <div className="min-w-0">
            {eyebrow && (
              <p className="text-[0.65rem] font-medium uppercase tracking-[0.2em] text-muted">
                {eyebrow}
              </p>
            )}
            {title && (
              <h2 id={headingId} className="truncate text-sm font-semibold text-fg">
                {title}
              </h2>
            )}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={`min-h-0 flex-1 px-5 pb-5 pt-3 ${bodyClassName}`}>{children}</div>
    </Component>
  );
}

export function Stat({
  label,
  value,
  tone = "default",
  hint,
}: {
  label: string;
  value: React.ReactNode;
  tone?: "default" | "up" | "down" | "warn" | "gold";
  hint?: React.ReactNode;
}) {
  const toneClass = {
    default: "text-fg",
    up: "text-up",
    down: "text-down",
    warn: "text-warn",
    gold: "text-gold",
  }[tone];

  return (
    <div className="min-w-0">
      <p className="text-[0.65rem] font-medium uppercase tracking-[0.18em] text-muted">{label}</p>
      <p className={`mt-1 truncate font-mono text-xl font-semibold tabular-nums ${toneClass}`}>{value}</p>
      {hint && <p className="mt-0.5 truncate text-xs text-muted">{hint}</p>}
    </div>
  );
}

export function SegmentedToggle<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex rounded-full border border-line bg-black/30 p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={`min-h-8 rounded-full px-3 text-xs font-medium transition-colors ${
            value === o.value ? "bg-gold text-ink" : "text-muted hover:text-fg"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
