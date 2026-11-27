/**
 * 回归测试：当 ComfyUI 浏览器标签页处于后台或被窗口完全遮挡（document.hidden === true 或
 * document.visibilityState === "hidden"）时，Chromium/Edge 会暂停 requestAnimationFrame 并深度节流
 * setTimeout。非 <textarea> 控件（如 KSampler.steps）在写入后不得因此卡死等待 90s 超时。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { awaitFrontendWidgetFlush, runSetWidget } from "../../web/js/lib/set-widget.js";

function withGlobals(overrides, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, desc] of saved.entries()) {
        if (desc === undefined) delete globalThis[key];
        else Object.defineProperty(globalThis, key, desc);
      }
    });
}

function withBudget(work, ms = 200) {
  return Promise.race([
    Promise.resolve().then(work),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`hidden-tab widget flush hung past ${ms}ms`)), ms);
    }),
  ]);
}

test("hidden document: awaitFrontendWidgetFlush settles via microtasks without waiting on rAF or setTimeout", async () => {
  let rafCalls = 0;
  let cleared = 0;
  await withGlobals(
    {
      document: { hidden: true, visibilityState: "hidden" },
      requestAnimationFrame: () => {
        rafCalls += 1;
        return 1;
      },
    },
    async () => {
      await withBudget(() =>
        awaitFrontendWidgetFlush({
          // 模拟 Edge 后台深度节流：setTimeout 永远不会按时触发
          setTimer: () => 42,
          clearTimer: (id) => {
            if (id === 42) cleared += 1;
          },
        }),
      );
    },
  );
  assert.equal(rafCalls, 0, "hidden document must not wait on paused requestAnimationFrame");
  assert.equal(cleared, 1, "timeout handle must be cleared immediately on microtask settle");
});

test("visibilityState === 'hidden' without document.hidden flag also skips paused rAF", async () => {
  let rafCalls = 0;
  await withGlobals(
    {
      document: { visibilityState: "hidden" },
      requestAnimationFrame: () => {
        rafCalls += 1;
        return 1;
      },
    },
    async () => {
      await withBudget(() =>
        awaitFrontendWidgetFlush({
          setTimer: () => 1,
          clearTimer: () => {},
        }),
      );
    },
  );
  assert.equal(rafCalls, 0);
});

test("hidden document: runSetWidget on KSampler numeric steps acks immediately while rAF and setTimeout are frozen", async () => {
  const stepsWidget = { name: "steps", type: "number", value: 10, options: { min: 1, max: 10000 } };
  const seedWidget = { name: "seed", type: "number", value: 42 };
  const controlWidget = { name: "control_after_generate", type: "combo", value: "randomize", options: { values: ["fixed", "increment", "decrement", "randomize"] } };
  const node = { id: 877, type: "KSampler", widgets: [seedWidget, controlWidget, stepsWidget] };

  let rafCalls = 0;
  const res = await withGlobals(
    {
      document: { hidden: true, visibilityState: "hidden" },
      requestAnimationFrame: () => {
        rafCalls += 1;
        return 1;
      },
    },
    () =>
      withBudget(() =>
        runSetWidget(node, "steps", 11, {
          registry: { KSampler: {} },
          getFreshObjectInfo: async () => ({ KSampler: {} }),
          // 模拟后台冻结定时器：只检验不会卡死在默认 flush
        }),
      ),
  );

  assert.equal(rafCalls, 0);
  assert.equal(res.applied, true);
  assert.equal(res.set.node_id, 877);
  assert.equal(res.set.widget, "steps");
  assert.equal(res.set.value, 11);
  assert.equal(stepsWidget.value, 11);
  assert.equal(res.error, undefined);
});

test("visible document: awaitFrontendWidgetFlush preserves original rAF + timeout behavior", async () => {
  let rafCalls = 0;
  const timers = [];
  await withGlobals(
    {
      document: { hidden: false, visibilityState: "visible" },
      requestAnimationFrame: () => {
        rafCalls += 1;
        return 1;
      },
    },
    async () => {
      const pending = awaitFrontendWidgetFlush({
        setTimer: (fn) => {
          timers.push(fn);
          return timers.length;
        },
        clearTimer: () => {},
      });
      await new Promise((resolve) => queueMicrotask(resolve));
      assert.equal(rafCalls, 1, "visible document must still schedule requestAnimationFrame");
      assert.equal(timers.length, 1);
      timers[0]();
      await pending;
    },
  );
});

test("throwing document.hidden getter fails open to normal rAF wait", async () => {
  let rafCalls = 0;
  const brokenDoc = {};
  Object.defineProperty(brokenDoc, "hidden", {
    get() {
      throw new Error("denied");
    },
  });
  await withGlobals(
    {
      document: brokenDoc,
      requestAnimationFrame: (cb) => {
        rafCalls += 1;
        queueMicrotask(cb);
        return 1;
      },
    },
    async () => {
      await withBudget(() => awaitFrontendWidgetFlush());
    },
  );
  assert.equal(rafCalls, 1);
});
