import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HostStartupGate } from "../src/startup-gate.js";
import { explainAuthFailure, StreamTranslator } from "../src/translator.js";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("HostStartupGate", () => {
  it("holds the second startup on a host until the first releases", async () => {
    const gate = new HostStartupGate();
    const release1 = await gate.acquire("box-a");

    let secondDone = false;
    const second = gate.acquire("box-a").then((release) => {
      secondDone = true;
      return release;
    });

    await delay(20);
    assert.equal(secondDone, false, "second startup must wait while the first holds the gate");

    release1();
    const release2 = await second;
    assert.equal(secondDone, true);

    let thirdDone = false;
    const third = gate.acquire("box-a").then((release) => {
      thirdDone = true;
      return release;
    });
    await delay(20);
    assert.equal(thirdDone, false, "third startup must wait for the second");
    release2();
    const release3 = await third;
    assert.equal(thirdDone, true);
    release3();
  });

  it("treats a repeated release as a no-op", async () => {
    const gate = new HostStartupGate();
    const release1 = await gate.acquire("box-a");
    let secondDone = false;
    const second = gate.acquire("box-a").then((release) => {
      secondDone = true;
      return release;
    });

    release1();
    release1();
    const release2 = await second;
    assert.equal(secondDone, true);
    release2();
    release2();
  });

  it("does not block startups on other hosts", async () => {
    const gate = new HostStartupGate();
    const releaseA = await gate.acquire("box-a");

    let bStarted = false;
    const releaseB = await Promise.race([
      gate.acquire("box-b").then((release) => {
        bStarted = true;
        return release;
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("box-b startup must not wait on box-a")), 500),
      ),
    ]);
    assert.equal(bStarted, true);
    releaseA();
    releaseB();
  });

  it("queues three startups strictly in order", async () => {
    const gate = new HostStartupGate();
    const order: Array<number> = [];

    let releaseFirst!: () => void;
    const first = gate.acquire("box-a").then((release) => {
      order.push(1);
      releaseFirst = release;
    });
    await first;

    const second = gate.acquire("box-a").then((release) => {
      order.push(2);
      return release;
    });
    const third = gate.acquire("box-a").then((release) => {
      order.push(3);
      return release;
    });

    await delay(20);
    assert.deepEqual(order, [1], "only the first startup may run");
    releaseFirst();
    const release2 = await second;
    assert.deepEqual(order, [1, 2], "second starts only after the first releases");
    release2();
    const release3 = await third;
    assert.deepEqual(order, [1, 2, 3], "third starts only after the second releases");
    release3();
  });
});

describe("AUTH failure wording", () => {
  it("names the remote host and the re-login commands", () => {
    const message = explainAuthFailure(
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      "shiopan@debian",
    );
    assert.match(message, /shiopan@debian/);
    assert.match(message, /claude auth login/);
    assert.match(message, /claude setup-token/);
    assert.match(message, /OAuth session expired/);
  });

  it("maps the CLI auth failure to the AUTH code", () => {
    const t = new StreamTranslator({ relayEnabled: false });
    [...t.push({
      type: "result",
      is_error: true,
      result: "Failed to authenticate: OAuth session expired and could not be refreshed",
    })];
    assert.equal(t.finishReason?.kind, "error");
    if (t.finishReason?.kind === "error") {
      assert.equal(t.finishReason.failure.code, "AUTH");
    }
  });
});
