import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  describeWindow,
  parseRateLimitEvent,
  usageCacheFilePath,
  UsageTracker,
  USAGE_STALE_AFTER_MS,
} from "../src/usage.js";
import type { UsageBoxTarget } from "../src/usage.js";

const TARGET: UsageBoxTarget = {
  providerId: "remote-claude-dev",
  boxName: "Dev",
  host: "user@remote-a",
};

const T0 = Date.parse("2026-12-14T08:00:00.000Z");
const SEC = (ms: number) => Math.floor(ms / 1000);

function unifiedEvent(five: number, seven: number, extra: Record<string, unknown> = {}) {
  return {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      resetsAt: SEC(T0 + 2 * 3600_000),
      rateLimitType: "five_hour",
      overageStatus: "allowed",
      isUsingOverage: false,
      unifiedWindows: {
        five_hour: { utilization: five, resetsAt: SEC(T0 + 2 * 3600_000) },
        seven_day: { utilization: seven, resetsAt: SEC(T0 + 3 * 86_400_000) },
      },
      ...extra,
    },
    uuid: "u1",
    session_id: "s1",
  };
}

describe("passive rate_limit_event quota tracking", () => {
  it("ignores non rate_limit_event frames", () => {
    assert.equal(parseRateLimitEvent({ type: "assistant" }), undefined);
    assert.equal(parseRateLimitEvent({ type: "rate_limit_event" }), undefined);
    assert.equal(parseRateLimitEvent(null), undefined);
  });

  it("parses unifiedWindows (fractional utilization, epoch-second resets) into ordered windows", () => {
    const obs = parseRateLimitEvent(unifiedEvent(0.24, 0.13));
    assert.ok(obs?.fullWindows);
    assert.deepEqual(
      obs.fullWindows.map((w) => [w.id, w.kind, Math.round(w.usedPercent)]),
      [
        ["five_hour", "session", 24],
        ["seven_day", "weekly", 13],
      ],
    );
    assert.equal(obs.fullWindows[0]?.resetsAt, SEC(T0 + 2 * 3600_000) * 1000);
    assert.equal(obs.status, "allowed");
    assert.equal(obs.isUsingOverage, false);
  });

  it("parses a warning-only event (top-level utilization) and a rejected event without utilization", () => {
    const warn = parseRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.82, resetsAt: SEC(T0) },
    });
    assert.equal(warn?.partialWindow?.id, "seven_day");
    assert.equal(Math.round(warn?.partialWindow?.usedPercent ?? 0), 82);
    assert.equal(warn?.partialWindow?.severity, "allowed_warning");

    const rejected = parseRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: SEC(T0) },
    });
    assert.equal(rejected?.partialWindow?.usedPercent, 100);
  });

  it("labels model-scoped weekly windows", () => {
    assert.deepEqual(describeWindow("seven_day_opus"), { label: "Opus weekly", kind: "model", model: "Opus" });
    assert.equal(describeWindow("five_hour").kind, "session");
  });

  it("merges partial updates, keeps status-only events, expires passed resets, and flags staleness", () => {
    let now = T0;
    const tracker = new UsageTracker({ now: () => now });

    assert.equal(tracker.getCached(TARGET).ok, false);

    assert.equal(tracker.observeFrame(TARGET.providerId, { type: "result" }), false);
    assert.equal(tracker.observeFrame(TARGET.providerId, unifiedEvent(0.24, 0.13)), true);

    let snap = tracker.getCached(TARGET);
    assert.equal(snap.ok, true);
    assert.equal(snap.fetchedAt, T0);
    assert.equal(snap.windows.length, 2);
    assert.equal(snap.stale, false);
    assert.equal(snap.refreshing, false);
    assert.equal(snap.credits?.enabled, true);
    assert.equal(snap.credits?.capped, false);

    // Partial (warning) update replaces only that window.
    now += 60_000;
    tracker.observeFrame(TARGET.providerId, {
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.9, resetsAt: SEC(T0 + 2 * 3600_000) },
    });
    snap = tracker.getCached(TARGET);
    assert.equal(Math.round(snap.windows.find((w) => w.id === "five_hour")!.usedPercent), 90);
    assert.equal(Math.round(snap.windows.find((w) => w.id === "seven_day")!.usedPercent), 13);
    assert.equal(snap.status, "allowed_warning");

    // Status-only event keeps windows.
    tracker.observeFrame(TARGET.providerId, { type: "rate_limit_event", rate_limit_info: { status: "allowed" } });
    assert.equal(tracker.getCached(TARGET).windows.length, 2);

    // After the 5h reset passes, that window reads as refilled.
    now = T0 + 2 * 3600_000 + 1;
    snap = tracker.getCached(TARGET);
    assert.equal(snap.windows.find((w) => w.id === "five_hour")!.usedPercent, 0);
    assert.equal(snap.stale, true);
    assert.ok(now - snap.fetchedAt > USAGE_STALE_AFTER_MS);

    // Other boxes are isolated (keyed by providerId, not host).
    assert.equal(tracker.getCached({ ...TARGET, providerId: "remote-claude-other" }).ok, false);

    tracker.forget(TARGET.providerId);
    assert.equal(tracker.getCached(TARGET).ok, false);
  });

  it("persists across restarts and ignores the old v1 (direct-API) cache format", () => {
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-usage-"));
    try {
      const storeOpts = { env: { DSH_HOME: dshHome } };
      const file = usageCacheFilePath(storeOpts);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ "user@remote-a": { fetchedAt: T0, windows: [] } }));
      assert.equal(new UsageTracker({ storeOpts, now: () => T0 }).getCached(TARGET).ok, false);

      const t1 = new UsageTracker({ storeOpts, now: () => T0 });
      t1.observeFrame(TARGET.providerId, unifiedEvent(0.5, 0.2));
      const persisted = JSON.parse(readFileSync(file, "utf8")) as { version: number };
      assert.equal(persisted.version, 2);

      const t2 = new UsageTracker({ storeOpts, now: () => T0 + 1000 });
      const snap = t2.getCached(TARGET);
      assert.equal(snap.ok, true);
      assert.equal(Math.round(snap.windows[0]!.usedPercent), 50);
    } finally {
      rmSync(dshHome, { recursive: true, force: true });
    }
  });
});
