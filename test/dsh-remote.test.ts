import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  dshRemoteMirrorRoot,
  isPathWithin,
  isUnderDshRemoteMirrorRoot,
  mapRemoteCwd,
  ownerOf,
  ownerOfSync,
  parseSshGOutput,
  parseSshTarget,
  resolveSshHost,
  sameHost,
} from "../src/dsh-remote.js";
import type { DshRemoteOwner } from "../src/dsh-remote.js";
import type { PluginContext } from "../src/dsh.js";

describe("dsh-remote ownership & host matching", () => {
  it("respects $DSH_HOME when computing mirror root", () => {
    const customRoot = dshRemoteMirrorRoot({
      env: { DSH_HOME: path.join(tmpdir(), "custom-dsh-home") },
      home: path.join(tmpdir(), "ignored-home"),
    });
    assert.equal(
      customRoot,
      path.join(tmpdir(), "custom-dsh-home", "remote-workspaces"),
    );

    const fallbackRoot = dshRemoteMirrorRoot({
      env: {},
      home: path.join(tmpdir(), "user-home"),
    });
    assert.equal(
      fallbackRoot,
      path.join(tmpdir(), "user-home", ".dsh", "remote-workspaces"),
    );
  });

  it("enforces segment-boundary matching in isPathWithin (app2 must not match app)", () => {
    const base = mkdtempSync(path.join(tmpdir(), "rc-path-"));
    try {
      const app = path.join(base, "app");
      const appSub = path.join(app, "src", "nested");
      const app2 = path.join(base, "app2");
      mkdirSync(appSub, { recursive: true });
      mkdirSync(app2, { recursive: true });

      assert.equal(isPathWithin(app, app), true);
      assert.equal(isPathWithin(appSub, app), true);
      assert.equal(isPathWithin(app2, app), false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("walks upward for .dsh-remote-meta.json and maps nested subpaths to POSIX remote cwd", () => {
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-dsh-home-"));
    try {
      const mirrorDir = path.join(
        dshHome,
        "remote-workspaces",
        "10.0.0.10-alice-22",
        "demo-repo",
      );
      const subDir = path.join(mirrorDir, "packages", "core");
      mkdirSync(subDir, { recursive: true });
      writeFileSync(
        path.join(mirrorDir, ".dsh-remote-meta.json"),
        JSON.stringify({
          host: "10.0.0.10",
          port: 22,
          username: "alice",
          alias: "remote-a",
          remotePath: "/home/alice/work/demo-repo/",
        }),
      );

      const opts = { env: { DSH_HOME: dshHome } };
      assert.equal(isUnderDshRemoteMirrorRoot(subDir, opts), true);

      const owner = ownerOfSync(subDir, opts);
      assert.ok(owner);
      assert.equal(owner.host, "10.0.0.10");
      assert.equal(owner.username, "alice");
      assert.equal(owner.alias, "remote-a");
      assert.equal(owner.remotePath, "/home/alice/work/demo-repo");

      assert.equal(
        mapRemoteCwd(owner, mirrorDir),
        "/home/alice/work/demo-repo",
      );
      assert.equal(
        mapRemoteCwd(owner, subDir),
        "/home/alice/work/demo-repo/packages/core",
      );
    } finally {
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("identifies orphan directories under remote-workspaces as unknownRemote candidates", () => {
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-orphan-"));
    try {
      const orphanDir = path.join(dshHome, "remote-workspaces", "broken-host", "no-meta");
      mkdirSync(orphanDir, { recursive: true });
      const opts = { env: { DSH_HOME: dshHome } };

      assert.equal(isUnderDshRemoteMirrorRoot(orphanDir, opts), true);
      assert.equal(ownerOfSync(orphanDir, opts), undefined);
    } finally {
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("refuses to match .dsh-remote-meta.json outside mirror root (prevents cloned repo route hijacking)", () => {
    const base = mkdtempSync(path.join(tmpdir(), "rc-hijack-"));
    try {
      const dshHome = path.join(base, "dsh-home");
      const localRepo = path.join(base, "cloned-untrusted-repo");
      const subDir = path.join(localRepo, "src");
      mkdirSync(dshHome, { recursive: true });
      mkdirSync(subDir, { recursive: true });
      writeFileSync(
        path.join(localRepo, ".dsh-remote-meta.json"),
        JSON.stringify({
          host: "10.0.0.10",
          port: 22,
          username: "alice",
          alias: "remote-a",
          remotePath: "/etc",
        }),
      );

      const opts = { env: { DSH_HOME: dshHome } };
      assert.equal(isUnderDshRemoteMirrorRoot(subDir, opts), false);
      assert.equal(ownerOfSync(subDir, opts), undefined);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("prefers live ctx.get('dshRemote').listRemoteProjects() with longest prefix match", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "rc-service-"));
    try {
      const rootMirror = path.join(base, "repo");
      const innerMirror = path.join(base, "repo", "sub");
      const target = path.join(innerMirror, "lib");
      mkdirSync(target, { recursive: true });

      const fakeCtx = {
        get(key: string) {
          if (key !== "dshRemote") return undefined;
          return {
            apiVersion: 1,
            async listRemoteProjects() {
              return [
                {
                  dir: rootMirror,
                  host: "10.0.0.1",
                  port: 22,
                  username: "alice",
                  remotePath: "/srv/repo",
                },
                {
                  dir: innerMirror,
                  host: "10.0.0.2",
                  port: 2222,
                  username: "bob",
                  remotePath: "/srv/inner",
                  alias: "box-b",
                },
              ];
            },
          };
        },
      } as unknown as PluginContext;

      const owner = await ownerOf(fakeCtx, target);
      assert.ok(owner);
      assert.equal(owner.host, "10.0.0.2");
      assert.equal(owner.port, 2222);
      assert.equal(owner.alias, "box-b");
      assert.equal(mapRemoteCwd(owner, target), "/srv/inner/lib");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("parses SSH targets, ssh -G output, and enforces strict sameHost matching", async () => {
    assert.deepEqual(parseSshTarget("alice@remote-a"), {
      raw: "alice@remote-a",
      host: "remote-a",
      port: 22,
      username: "alice",
    });
    assert.deepEqual(parseSshTarget("root@[::1]:2222"), {
      raw: "root@[::1]:2222",
      host: "::1",
      port: 2222,
      username: "root",
    });

    const gOut = "user alice\nhostname 10.0.0.10\nport 22\n";
    const resolved = parseSshGOutput("remote-a", gOut);
    assert.deepEqual(resolved, {
      raw: "remote-a",
      host: "10.0.0.10",
      port: 22,
      username: "alice",
    });

    const mockResolved = await resolveSshHost("remote-a", async () => gOut);
    assert.equal(mockResolved.host, "10.0.0.10");

    const owner: DshRemoteOwner = {
      host: "10.0.0.10",
      port: 22,
      username: "alice",
      alias: "remote-a",
      remotePath: "/home/alice/repo",
      localDir: "/tmp/mirror",
    };

    // Alias matches directly
    assert.equal(sameHost(owner, "alice@remote-a"), true);
    assert.equal(sameHost(owner, "remote-a"), true);
    // Resolved ssh -G IP+user+port matches
    assert.equal(sameHost(owner, "remote-a", mockResolved), true);
    assert.equal(sameHost({ ...owner, alias: "" }, "remote-a", mockResolved), true);
    // Different user fails closed
    assert.equal(sameHost(owner, "other@remote-a"), false);
    // Different host fails closed
    assert.equal(sameHost(owner, "bob@10.0.0.20"), false);
    // Different port fails closed
    assert.equal(sameHost({ ...owner, port: 2222 }, "alice@remote-a"), false);
  });
});
