import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DshRemoteOwner } from "../src/dsh-remote.js";
import { resolveBridgeRoute, RouteError } from "../src/route.js";

const OWNER_X: DshRemoteOwner = {
  host: "10.0.0.20",
  port: 22,
  username: "bob",
  alias: "remote-b",
  remotePath: "/home/bob/repo",
  localDir: "C:\\Users\\test\\.dsh\\remote-workspaces\\remote-b\\repo",
};

describe("resolveBridgeRoute unified A/B/C/D decision table & fail-closed invariants", () => {
  it("selects Route B for same-host dsh-remote workspace when cwd mapping is enabled", () => {
    const res = resolveBridgeRoute({
      workspace: {
        kind: "dshRemote",
        owner: OWNER_X,
        mappedRemotePath: "/home/bob/repo/pkg",
      },
      boxName: "RemoteB",
      boxHost: "remote-b",
      bridgeEnabled: true,
      routePreference: "auto",
      dshRemoteCwdMapping: true,
      isSameHost: true,
    });

    assert.equal(res.route, "B");
    assert.equal(res.useBridge, false);
    assert.equal(res.remoteCwd, "/home/bob/repo/pkg");
  });

  it("allows explicit routePreference='bridge' to force Route C even on same-host dsh-remote", () => {
    const res = resolveBridgeRoute({
      workspace: {
        kind: "dshRemote",
        owner: OWNER_X,
        mappedRemotePath: "/home/bob/repo",
      },
      boxName: "RemoteB",
      boxHost: "remote-b",
      bridgeEnabled: true,
      routePreference: "bridge",
      dshRemoteCwdMapping: true,
      isSameHost: true,
    });

    assert.equal(res.route, "C");
    assert.equal(res.useBridge, true);
  });

  it("selects Route A for local workspace when bridge is enabled", () => {
    const res = resolveBridgeRoute({
      workspace: { kind: "local" },
      boxName: "RemoteA",
      boxHost: "alice@remote-a",
      bridgeEnabled: true,
      routePreference: "auto",
      dshRemoteCwdMapping: true,
      isSameHost: false,
    });

    assert.equal(res.route, "A");
    assert.equal(res.useBridge, true);
    assert.equal(res.remoteCwd, undefined);
  });

  it("falls back conservatively to Route D for local workspace when bridge is disabled", () => {
    const res = resolveBridgeRoute({
      workspace: { kind: "local" },
      boxName: "RemoteA",
      boxHost: "alice@remote-a",
      bridgeEnabled: false,
      routePreference: "auto",
      dshRemoteCwdMapping: true,
      isSameHost: false,
    });

    assert.equal(res.route, "D");
    assert.equal(res.useBridge, false);
  });

  it("selects Route C for cross-host dsh-remote(X) + Claude(Y) when bridge is enabled", () => {
    const res = resolveBridgeRoute({
      workspace: {
        kind: "dshRemote",
        owner: OWNER_X,
        mappedRemotePath: "/home/bob/repo",
      },
      boxName: "RemoteA",
      boxHost: "alice@remote-a",
      bridgeEnabled: true,
      routePreference: "auto",
      dshRemoteCwdMapping: true,
      isSameHost: false,
    });

    assert.equal(res.route, "C");
    assert.equal(res.useBridge, true);
    assert.equal(res.owner?.host, "10.0.0.20");
  });

  it("fails closed on cross-host dsh-remote when bridge is disabled", () => {
    assert.throws(
      () =>
        resolveBridgeRoute({
          workspace: {
            kind: "dshRemote",
            owner: OWNER_X,
            mappedRemotePath: "/home/bob/repo",
          },
          boxName: "RemoteA",
          boxHost: "alice@remote-a",
          bridgeEnabled: false,
          routePreference: "auto",
          dshRemoteCwdMapping: true,
          isSameHost: false,
        }),
      (err: unknown) =>
        err instanceof RouteError && err.code === "CROSS_HOST_BRIDGE_DISABLED",
    );
  });

  it("fails closed on cross-host dsh-remote when routePreference='direct'", () => {
    assert.throws(
      () =>
        resolveBridgeRoute({
          workspace: {
            kind: "dshRemote",
            owner: OWNER_X,
            mappedRemotePath: "/home/bob/repo",
          },
          boxName: "RemoteA",
          boxHost: "alice@remote-a",
          bridgeEnabled: true,
          routePreference: "direct",
          dshRemoteCwdMapping: true,
          isSameHost: false,
        }),
      (err: unknown) =>
        err instanceof RouteError && err.code === "CROSS_HOST_BRIDGE_DISABLED",
    );
  });

  it("always fails closed on unknownRemote mirror workspaces", () => {
    assert.throws(
      () =>
        resolveBridgeRoute({
          workspace: {
            kind: "unknownRemote",
            cwd: "C:\\Users\\test\\.dsh\\remote-workspaces\\mystery\\repo",
          },
          boxName: "RemoteA",
          boxHost: "alice@remote-a",
          bridgeEnabled: true,
          routePreference: "auto",
          dshRemoteCwdMapping: true,
          isSameHost: false,
        }),
      (err: unknown) =>
        err instanceof RouteError && err.code === "UNKNOWN_REMOTE_WORKSPACE",
    );
  });
});
