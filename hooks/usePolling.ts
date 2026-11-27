"use client";

import { useEffect, useState } from "react";

type Entry = {
  data: unknown;
  error: string | null;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | null;
  inFlight: boolean;
};

const entries = new Map<string, Entry>();

async function load(url: string, entry: Entry) {
  if (entry.inFlight) return;
  entry.inFlight = true;
  try {
    const res = await fetch(url, { cache: "no-store" });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      entry.error = (json && typeof json.error === "string" && json.error) || `HTTP ${res.status}`;
    } else {
      entry.data = json;
      entry.error = null;
    }
  } catch (error) {
    entry.error = error instanceof Error ? error.message : "Network error";
  } finally {
    entry.inFlight = false;
    entry.listeners.forEach((l) => l());
  }
}

/**
 * Shared poller: one request stream per URL no matter how many widgets read
 * it, paused while the tab is hidden and refreshed on return.
 */
export function usePolling<T>(url: string, intervalMs: number) {
  const [, force] = useState(0);

  useEffect(() => {
    let entry = entries.get(url);
    if (!entry) {
      entry = { data: null, error: null, listeners: new Set(), timer: null, inFlight: false };
      entries.set(url, entry);
    }
    const e = entry;
    const rerender = () => force((n) => n + 1);
    e.listeners.add(rerender);

    const start = () => {
      if (e.timer) return;
      e.timer = setInterval(() => {
        if (document.visibilityState === "visible") void load(url, e);
      }, intervalMs);
    };

    const onVisible = () => {
      if (document.visibilityState === "visible") void load(url, e);
    };

    if (e.data === null) void load(url, e);
    start();
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      e.listeners.delete(rerender);
      document.removeEventListener("visibilitychange", onVisible);
      if (e.listeners.size === 0 && e.timer) {
        clearInterval(e.timer);
        e.timer = null;
      }
    };
  }, [url, intervalMs]);

  const entry = entries.get(url);
  return {
    data: (entry?.data ?? null) as T | null,
    error: entry?.error ?? null,
  };
}
