import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";

type Props = Record<string, any>;
interface Elem {
  type: string | ((props: Props) => unknown);
  props: Props;
  children: Array<unknown>;
}

/** Tiny hook runtime: enough of React to drive the real Settings page through its event handlers. */
function mountSettings(fetchImpl: (url: string, init?: { method?: string; body?: string }) => unknown) {
  const stores = new Map<string, Array<any>>();
  let hooks: Array<any> = [];
  let cursor = 0;
  let effects: Array<() => void> = [];
  const React = {
    createElement: (type: Elem["type"], props: Props | null, ...children: Array<unknown>): Elem => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity),
    }),
    useState: (init: unknown) => {
      const store = hooks;
      const i = cursor++;
      if (!(i in store)) store[i] = typeof init === "function" ? (init as () => unknown)() : init;
      return [
        store[i],
        (v: unknown) => {
          store[i] = typeof v === "function" ? (v as (p: unknown) => unknown)(store[i]) : v;
        },
      ];
    },
    useRef: (v: unknown) => {
      const i = cursor++;
      return (hooks[i] ??= { current: v });
    },
    useCallback: (fn: unknown) => fn,
    useEffect: (fn: () => void) => {
      const i = cursor++;
      if (!hooks[i]) {
        hooks[i] = true;
        effects.push(fn);
      }
    },
    useSyncExternalStore: (_s: unknown, get: () => unknown) => get(),
  };

  let Settings!: (props: Props) => unknown;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (entry: { factory: (req: () => unknown) => { apply(ctx: unknown): void } }) =>
          entry.factory(() => React).apply({
            slots: {
              inject: (_n: string, cb: () => void) => cb(),
              register: (spec: { name: string }, c: (props: Props) => unknown) => {
                if (spec.name === "settings.section") Settings = c;
              },
            },
          }),
      },
    },
    document: { documentElement: { lang: "en" } },
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      const body = fetchImpl(url, init);
      return { ok: !(body as Props).error, status: 200, text: async () => JSON.stringify(body) };
    },
  };
  vm.runInNewContext(readFileSync(path.resolve("src/client.js"), "utf8"), sandbox);

  const expand = (node: unknown, key: string): unknown => {
    if (!node || typeof node !== "object") return node;
    const el = node as Elem;
    if (typeof el.type === "function") {
      const prev = [hooks, cursor] as const;
      hooks = stores.get(key) ?? [];
      stores.set(key, hooks);
      cursor = 0;
      const out = el.type(el.props);
      [hooks, cursor] = prev;
      return expand(out, `${key}>`);
    }
    return { ...el, children: el.children.map((c, i) => expand(c, `${key}/${i}`)) };
  };

  const render = () => {
    const tree = expand({ type: Settings, props: {}, children: [] }, "root");
    const all: Array<Elem> = [];
    let text = "";
    const walk = (n: unknown) => {
      if (typeof n === "string" || typeof n === "number") text += `${n}\n`;
      else if (n && typeof n === "object") {
        all.push(n as Elem);
        (n as Elem).children.forEach(walk);
      }
    };
    walk(tree);
    const pending = effects;
    effects = [];
    pending.forEach((fn) => fn());
    return { all, text };
  };
  return { render, settle: () => new Promise((r) => setTimeout(r, 5)) };
}

const CONFIG = {
  route: "auto",
  dshRemoteCwdMapping: true,
  simplifyModels: true,
  command: "claude",
  permissionMode: "dsh",
  idleTimeoutMs: 1_800_000,
  processIdleMs: 1_800_000,
  maxProcesses: 2,
  debug: false,
};
const BOX = { providerId: "remote-claude-a", name: "a", host: "u@a", bridge: true, command: "", models: [] };

describe("Settings page interactions", () => {
  const open = async (respond: (url: string, init?: { method?: string; body?: string }) => unknown) => {
    const page = mountSettings(respond);
    page.render();
    await page.settle();
    return page;
  };
  const idleInput = (r: { all: Array<Elem> }) =>
    r.all.filter((e) => e.type === "input" && e.props.type === "number")[1]!;

  it("lets the user clear and retype a number, and normalizes it on blur", async () => {
    const page = await open(() => ({ config: CONFIG, boxes: [] }));
    assert.equal(idleInput(page.render()).props.value, "1800");
    for (const text of ["", "6", "60", "600"]) {
      idleInput(page.render()).props.onChange({ target: { value: text } });
      assert.equal(idleInput(page.render()).props.value, text, "typing must never be rewritten");
    }
    idleInput(page.render()).props.onBlur();
    assert.equal(idleInput(page.render()).props.value, "600");

    idleInput(page.render()).props.onChange({ target: { value: "1" } });
    idleInput(page.render()).props.onBlur();
    assert.equal(idleInput(page.render()).props.value, "5", "too small is raised to the minimum");

    idleInput(page.render()).props.onChange({ target: { value: "" } });
    idleInput(page.render()).props.onBlur();
    assert.equal(idleInput(page.render()).props.value, "5", "empty keeps the previous value");
  });

  it("saves only the toggled setting, keeps unsaved edits, and reverts nothing when a save fails", async () => {
    const puts: Array<Props> = [];
    let reject = false;
    const page = await open((_url, init) => {
      if (init?.method !== "PUT") return { config: CONFIG, boxes: [BOX] };
      puts.push(JSON.parse(init.body!));
      if (reject) return { error: "nope" };
      return { config: { ...CONFIG, simplifyModels: false }, boxes: [BOX] };
    });
    idleInput(page.render()).props.onChange({ target: { value: "600" } });
    idleInput(page.render()).props.onBlur();

    const simplify = page.render().all.find((e) => e.type === "input" && e.props.type === "checkbox")!;
    simplify.props.onChange({ target: { checked: false } });
    await page.settle();
    assert.equal(JSON.stringify(puts), '[{"simplifyModels":false}]');
    assert.equal(idleInput(page.render()).props.value, "600", "unsaved edit must survive");

    reject = true;
    const bridge = page.render().all.find((e) => e.type === "button" && e.children[0] === "MCP Bridge: ON")!;
    bridge.props.onClick();
    await page.settle();
    assert.equal(puts[1]!.boxes[0].bridge, false);
    const after = page.render();
    assert.ok(after.text.includes("MCP Bridge: ON"), "must not show OFF while the bridge is still on");
    assert.ok(after.text.includes("nope"));
  });

  it("reports a failed model probe instead of success", async () => {
    const page = await open((url) =>
      url.endsWith("/probe")
        ? { config: CONFIG, boxes: [{ ...BOX, probeError: "Connection refused" }] }
        : { config: CONFIG, boxes: [BOX] },
    );
    page.render().all.find((e) => e.type === "button")!.props.onClick();
    await page.settle();
    const { text } = page.render();
    assert.ok(text.includes("Probe failed: a: Connection refused"));
  });
});
