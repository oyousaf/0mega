"use client";

import { useState } from "react";
import { motion } from "motion/react";
import { Modal } from "@mui/material";
import { FiSettings, FiPower } from "react-icons/fi";

import NotificationsPanel from "@/app/dashboard/NotificationsPanel";
import StatusPills from "@/components/bento/StatusPills";
import { useDashboard, refreshDashboard } from "@/hooks/useDashboard";

export default function DashboardHeader() {
  const dashboard = useDashboard(15000);

  const enabled = Boolean(dashboard?.automation?.enabled);
  const engineRunning = Boolean(dashboard?.engine?.running);

  const [busy, setBusy] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [openSettings, setOpenSettings] = useState(false);

  async function toggleAutomation() {
    if (busy) return;
    setBusy(true);
    setToggleError(null);

    try {
      const res = await fetch("/api/automation/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !enabled }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await refreshDashboard();
    } catch (err) {
      setToggleError(err instanceof Error ? err.message : "Toggle failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Modal open={openSettings} onClose={() => setOpenSettings(false)}>
        <motion.div
          initial={{ opacity: 0, scale: 0.96, y: 16 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          transition={{ duration: 0.25 }}
          className="glass absolute top-1/2 left-1/2 w-[90%] max-w-lg -translate-x-1/2 -translate-y-1/2 rounded-3xl p-6"
          role="dialog"
          aria-modal="true"
          aria-labelledby="settings-title"
        >
          <h2
            id="settings-title"
            className="mb-4 text-center text-xl font-semibold text-fg"
          >
            Settings
          </h2>
          <NotificationsPanel />
          <div className="mt-6 text-right">
            <button
              type="button"
              onClick={() => setOpenSettings(false)}
              className="min-h-11 rounded-full bg-gold px-5 text-sm font-semibold text-ink"
            >
              Close
            </button>
          </div>
        </motion.div>
      </Modal>

      <header className="sticky top-0 z-50 pt-[calc(env(safe-area-inset-top)+0.75rem)]">
        <div className="glass mx-auto flex max-w-7xl flex-col gap-3 rounded-3xl px-4 py-3 sm:px-5 lg:flex-row lg:items-center lg:gap-5">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-baseline gap-3">
              <h1 className="text-xl font-semibold tracking-tight text-gold select-none">
                𝛀mega
              </h1>
            </div>

            <div className="flex gap-2 lg:hidden">
              <EngineButton
                enabled={enabled}
                running={engineRunning}
                busy={busy}
                onClick={toggleAutomation}
              />
              <SettingsButton onClick={() => setOpenSettings(true)} />
            </div>
          </div>

          <div className="min-w-0 flex-1">
            <StatusPills />
          </div>

          <div className="hidden shrink-0 gap-2 lg:flex">
            <EngineButton
              enabled={enabled}
              running={engineRunning}
              busy={busy}
              onClick={toggleAutomation}
            />
            <SettingsButton onClick={() => setOpenSettings(true)} />
          </div>
        </div>
        {toggleError && (
          <p
            role="alert"
            className="mx-auto mt-2 max-w-7xl px-4 text-xs text-down"
          >
            Engine toggle failed: {toggleError}
          </p>
        )}
      </header>
    </>
  );
}

function EngineButton({
  enabled,
  running,
  busy,
  onClick,
}: {
  enabled: boolean;
  running: boolean;
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <motion.button
      type="button"
      whileTap={{ scale: 0.94 }}
      disabled={busy}
      onClick={onClick}
      aria-pressed={enabled}
      aria-label={enabled ? "Stop trading engine" : "Start trading engine"}
      className={`flex min-h-11 items-center gap-2 rounded-full border px-4 text-xs font-semibold whitespace-nowrap transition-colors disabled:opacity-50 ${
        enabled
          ? "border-up/40 bg-up/10 text-up"
          : "border-line bg-white/4 text-muted hover:text-fg"
      }`}
    >
      <FiPower
        aria-hidden
        className={running ? "motion-safe:animate-breathe" : ""}
      />
      {enabled ? "Engine on" : "Engine off"}
    </motion.button>
  );
}

function SettingsButton({ onClick }: { onClick: () => void }) {
  return (
    <motion.button
      type="button"
      whileTap={{ scale: 0.92 }}
      onClick={onClick}
      aria-label="Open notification settings"
      className="flex size-11 items-center justify-center rounded-full border border-line bg-white/4 text-muted transition-colors hover:text-fg"
    >
      <FiSettings aria-hidden />
    </motion.button>
  );
}
