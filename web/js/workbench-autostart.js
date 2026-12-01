// The Agent Panel registers its sidebar tab asynchronously.  This companion
// opens that tab once the bridge is genuinely running, then returns the user to
// the tab they were using.  The panel is intentionally left mounted: its own
// lifecycle keeps the WebSocket alive after the tab is hidden.

const TAB_ID = "comfyui-mcp.agent";
const PANEL_ROOT_SELECTOR = ".cmcp-root";
const TAB_BUTTON_SUFFIX = "-tab-button";
const LEADER_KEY = "comfyui-workbench.autostart.leader";
const BRIDGE_WAIT_MS = 60000;
const BRIDGE_FAST_INTERVAL_MS = 1000;
const BRIDGE_SLOW_INTERVAL_MS = 5000;
const STARTUP_WAIT_MS = 30000;
const PANEL_MOUNT_WAIT_MS = 8000;
const STEP_MOUNT_WAIT_MS = 600;
const RENDER_GRACE_MS = 1200;
const CONNECT_SETTLE_MS = 2200;
const MAX_REGISTER_ATTEMPTS = 60;
const REGISTER_RETRY_INTERVAL_MS = 100;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveApp() {
  return window.comfyAPI?.app?.app ?? window.app ?? null;
}

function resolveApi() {
  return window.comfyAPI?.api?.api ?? window.api ?? null;
}

function readManagerActiveTabId(app) {
  const manager = app?.extensionManager;
  if (!manager) return null;
  const store = manager.sidebarTab || manager;
  const id = store?.activeSidebarTabId ?? manager.activeSidebarTabId;
  return typeof id === "string" && id ? id : null;
}

function domActiveTabId(root = typeof document !== "undefined" ? document : null) {
  const selected = root?.querySelector?.(".side-bar-button-selected");
  if (!selected) return null;
  const testId = selected.getAttribute?.("data-testid");
  if (typeof testId === "string" && testId.endsWith(TAB_BUTTON_SUFFIX))
    return testId.slice(0, -TAB_BUTTON_SUFFIX.length);
  const className = [...(selected.classList ?? [])]
    .find((name) => name.endsWith(TAB_BUTTON_SUFFIX) && name.length > TAB_BUTTON_SUFFIX.length);
  return className ? className.slice(0, -TAB_BUTTON_SUFFIX.length) : null;
}

export function activeTabId(app = null, root = typeof document !== "undefined" ? document : null) {
  const fromManager = readManagerActiveTabId(app);
  if (fromManager) return fromManager;
  return domActiveTabId(root);
}

export function findAgentTabButton(root = typeof document !== "undefined" ? document : null) {
  if (!root || typeof root.querySelector !== "function") return null;
  const marker = `${TAB_ID}${TAB_BUTTON_SUFFIX}`;
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(marker)
    : marker;
  try {
    const byTestId = root.querySelector(`[data-testid="${escaped}"]`);
    if (byTestId) return byTestId;
  } catch {
    // Fall through to the class-based selector used by older frontends.
  }
  try {
    return root.querySelector(`button[class~="${escaped}"]`);
  } catch {
    return null;
  }
}

async function waitFor(predicate, timeoutMs, intervalMs = 120) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

// 跨标签页领导权。
// 后台标签页的 setInterval 会被浏览器节流到 ≥60 秒，远超任何短租约；靠定时续租必然
// 在标签页仍存活时过期，让第二个 ComfyUI 标签页以为可以接管并重复抢连同一个画布桥。
// Web Locks 由浏览器持有、不受节流影响，页面关闭时自动释放，是唯一可靠的原子互斥。
//
// 这里不再提供 localStorage 回退：读-改-写不是原子操作，
// 「A 写 → A 回读 → B 写 → B 回读」会让两个标签页同时认为自己是 leader，
// 结果正是本扩展要防止的「重复抢连画布桥」。宁可明确不启用，也不假装互斥成立。
function acquireLeadership(id) {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (typeof locks?.request !== "function") {
    // 显式失败：不支持 Web Locks 的浏览器不会自动打开面板，需要用户手动点一次。
    console.warn("[comfyui-workbench] 该浏览器不支持 Web Locks，已跳过自动打开 Agent Panel；请手动点击面板标签页。");
    return Promise.resolve(null);
  }
  let releaseHold = null;
  let resolveAcquired;
  const acquired = new Promise((resolve) => { resolveAcquired = resolve; });
  const held = new Promise((resolve) => { releaseHold = resolve; });
  let released = false;
  let leaseSettled = false;
  const finishAcquire = (value) => {
    if (leaseSettled) return;
    leaseSettled = true;
    resolveAcquired(value);
  };
  const pagehide = () => { release(); };
  const release = () => {
    if (released) return;
    released = true;
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", pagehide);
    }
    releaseHold?.();
  };
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", pagehide, { once: true });
  }
  void locks
    .request(LEADER_KEY, { ifAvailable: true }, async (lock) => {
      if (!lock) {
        release();
        finishAcquire(null);
        return;
      }
      finishAcquire({
        isLeader: () => !released,
        release,
      });
      await held;
    })
    .catch(() => {
      release();
      finishAcquire(null);
    });
  return acquired;
}

async function bridgeIsRunning() {
  try {
    const api = resolveApi();
    const url = "/comfyui_mcp_panel/status";
    const response = api?.fetchApi
      ? await api.fetchApi(url, { cache: "no-store" })
      : await fetch(url, { cache: "no-store" });
    if (!response?.ok) return false;
    const status = await response.json();
    return status?.running === true;
  } catch {
    return false;
  }
}

function waitWhileHidden(onVisible, isHidden, isCancelled, checkIntervalMs) {
  return new Promise((resolve) => {
    let settled = false;
    let cleanup = null;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearInterval(timer);
      if (typeof cleanup === "function") {
        const fn = cleanup;
        cleanup = null;
        try { fn(); } catch { /* ignore */ }
      }
      resolve();
    };
    const pollMs = Math.max(10, Math.min(checkIntervalMs || 1000, 1000));
    timer = setInterval(() => {
      if (isCancelled?.() || isHidden?.() !== true) finish();
    }, pollMs);
    if (typeof onVisible === "function") {
      const registeredCleanup = onVisible(() => {
        if (isCancelled?.() || isHidden?.() !== true) finish();
      });
      if (settled) {
        if (typeof registeredCleanup === "function") {
          try { registeredCleanup(); } catch { /* ignore */ }
        }
      } else {
        cleanup = registeredCleanup;
      }
    }
    if (!settled && (isCancelled?.() || isHidden?.() !== true)) finish();
  });
}

// ComfyUI 常早于共享 Host 启动（甚至超出 60 秒后用户才在聊天端首次让 Agent 干活）：
// 快速期结束后不放弃退出，而是转为低频轮询；页面处于后台隐藏时暂停发探测请求，
// 回到前台立刻恢复探测。若用户期间已手工打开面板则返回 'mounted'。
export async function waitForBridgeReady(
  checkBridge,
  {
    fastWaitMs = BRIDGE_WAIT_MS,
    fastIntervalMs = BRIDGE_FAST_INTERVAL_MS,
    slowIntervalMs = BRIDGE_SLOW_INTERVAL_MS,
    isCancelled = null,
    isMounted = null,
    isHidden = null,
    onVisible = null,
  } = {},
) {
  const fastDeadline = Date.now() + Math.max(0, fastWaitMs);
  while (true) {
    if (isMounted?.()) return "mounted";
    if (isCancelled?.()) return false;
    if (isHidden?.() === true && Date.now() >= fastDeadline) {
      await waitWhileHidden(onVisible, isHidden, isCancelled, slowIntervalMs);
      continue;
    }
    if (await checkBridge()) return true;
    if (isMounted?.()) return "mounted";
    if (isCancelled?.()) return false;
    const interval = Date.now() < fastDeadline ? fastIntervalMs : slowIntervalMs;
    await sleep(interval);
  }
}

// 逐级尝试兼容不同版本 ComfyUI 前端（1.47–1.59+）的侧栏激活接口：
// 区分「DOM 真实选中/已挂载 .cmcp-root」与「仅 JS store 变量切换但未渲染（假激活）」：
// 1. 若 store 变量切换后未在宽限期内真正挂载或高亮，回退到 DOM button.click()（仅当按钮未带选中态）；
// 2. 若标签状态已在 store 或 DOM 激活，绝不再调用 toggleSidebarTab 以免误关刚打开的面板。
export async function activateTab(
  app,
  {
    root = typeof document !== "undefined" ? document : null,
    stepWaitMs = STEP_MOUNT_WAIT_MS,
    renderGraceMs = RENDER_GRACE_MS,
    pollIntervalMs = 80,
  } = {},
) {
  const isMounted = () => Boolean(root?.querySelector?.(PANEL_ROOT_SELECTOR));
  const isDomSelected = () => domActiveTabId(root) === TAB_ID;
  const isStoreSelected = () => readManagerActiveTabId(app) === TAB_ID;
  const isConfirmed = () => isMounted() || isDomSelected();
  if (isConfirmed()) return true;

  const manager = app?.extensionManager;
  const store = manager?.sidebarTab || manager;
  const attempt = async (fn, { allowStoreOnly = false } = {}) => {
    try {
      await fn();
    } catch {
      return false;
    }
    if (isConfirmed()) return "confirmed";
    if (await waitFor(isConfirmed, stepWaitMs, pollIntervalMs)) return "confirmed";
    if (allowStoreOnly && isStoreSelected()) {
      if (await waitFor(isConfirmed, renderGraceMs, pollIntervalMs)) return "confirmed";
      return isConfirmed() ? "confirmed" : "store_only";
    }
    return false;
  };

  if (typeof manager?.setActiveSidebarTab === "function") {
    const outcome = await attempt(() => manager.setActiveSidebarTab(TAB_ID), { allowStoreOnly: true });
    if (outcome === "confirmed") return true;
  } else if (store && "activeSidebarTabId" in store) {
    const outcome = await attempt(() => { store.activeSidebarTabId = TAB_ID; }, { allowStoreOnly: true });
    if (outcome === "confirmed") return true;
  }

  if (!isConfirmed() && !isStoreSelected() && typeof store?.toggleSidebarTab === "function") {
    if ((await attempt(() => store.toggleSidebarTab(TAB_ID), { allowStoreOnly: true })) === "confirmed") return true;
  }
  if (!isConfirmed() && !isStoreSelected() && typeof manager?.toggleSidebarTab === "function" && manager !== store) {
    if ((await attempt(() => manager.toggleSidebarTab(TAB_ID), { allowStoreOnly: true })) === "confirmed") return true;
  }
  if (!isConfirmed() && !isStoreSelected() && typeof manager?.command?.execute === "function") {
    if ((await attempt(() => manager.command.execute(`Workspace.ToggleSidebarTab.${TAB_ID}`), { allowStoreOnly: true })) === "confirmed") return true;
  }
  if (!isConfirmed()) {
    const button = findAgentTabButton(root);
    if (!button) return isStoreSelected();
    if (!button.classList?.contains?.("side-bar-button-selected")) {
      const outcome = await attempt(() => button.click(), { allowStoreOnly: true });
      return outcome === "confirmed" || outcome === "store_only" || isConfirmed();
    }
    return isConfirmed();
  }
  return true;
}

function hasSidebarControl(app) {
  const manager = app?.extensionManager;
  if (!manager) return false;
  const store = manager.sidebarTab || manager;
  return (
    typeof manager.setActiveSidebarTab === "function" ||
    "activeSidebarTabId" in store ||
    typeof store?.toggleSidebarTab === "function" ||
    typeof manager.toggleSidebarTab === "function" ||
    typeof manager.command?.execute === "function"
  );
}

/** 将侧栏恢复至激活面板前用户正在使用的标签（若用户已切换去其他新标签则不再强抢）。 */
export async function restoreTab(
  app,
  targetTabId,
  { root = typeof document !== "undefined" ? document : null } = {},
) {
  const manager = app?.extensionManager;
  if (!manager || !targetTabId || targetTabId === TAB_ID) return false;
  const current = activeTabId(app, root);
  if (current === targetTabId) return true;
  // 若用户已主动切去另一个既非面板也非原标签的新标签页，尊重用户当前操作不强行切回。
  if (current && current !== TAB_ID && current !== targetTabId) return false;

  const store = manager.sidebarTab || manager;
  const safeRun = async (fn) => {
    try { await fn(); return true; }
    catch { return false; }
  };
  const restoredToTarget = () => activeTabId(app, root) === targetTabId;

  if (typeof manager.setActiveSidebarTab === "function") {
    if ((await safeRun(() => manager.setActiveSidebarTab(targetTabId))) && restoredToTarget()) return true;
  }
  if (typeof store?.toggleSidebarTab === "function") {
    if ((await safeRun(() => store.toggleSidebarTab(targetTabId))) && (restoredToTarget() || activeTabId(app, root) !== TAB_ID)) {
      return true;
    }
  }
  if (typeof manager.toggleSidebarTab === "function" && manager !== store) {
    if ((await safeRun(() => manager.toggleSidebarTab(targetTabId))) && (restoredToTarget() || activeTabId(app, root) !== TAB_ID)) {
      return true;
    }
  }
  if (typeof manager.command?.execute === "function") {
    if (await safeRun(() => manager.command.execute(`Workspace.ToggleSidebarTab.${targetTabId}`))) {
      return restoredToTarget() || activeTabId(app, root) !== TAB_ID;
    }
  }
  return false;
}

async function autostartOnce() {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const lease = await acquireLeadership(id);
  if (!lease) return;
  let keepLease = false;
  const lost = () => !lease.isLeader();
  try {
    const root = typeof document !== "undefined" ? document : null;
    if (root?.querySelector?.(PANEL_ROOT_SELECTOR)) {
      keepLease = true;
      return;
    }
    // ComfyUI 常先于 Agent 打开：前 60 秒按 1 秒探测，之后按 5 秒低频探测且后台隐藏时不发请求。
    const ready = await waitForBridgeReady(
      () => lease.isLeader() && bridgeIsRunning(),
      {
        isCancelled: lost,
        isMounted: () => Boolean(root?.querySelector?.(PANEL_ROOT_SELECTOR)),
        isHidden: () => Boolean(root) && root.visibilityState === "hidden",
        onVisible: root && typeof root.addEventListener === "function"
          ? (cb) => {
              const onChange = () => { if (root.visibilityState !== "hidden") cb(); };
              root.addEventListener("visibilitychange", onChange);
              return () => root.removeEventListener("visibilitychange", onChange);
            }
          : null,
      },
    );
    if (ready === "mounted") {
      keepLease = true;
      return;
    }
    if (!ready || lost()) return;
    // 兼容仅注册了侧栏 JS API 而按钮尚未渲染入 DOM 的新版前端，两种就绪信号满足其一即可尝试激活。
    const canActivate = await waitFor(
      () => Boolean(findAgentTabButton(root) || hasSidebarControl(resolveApp())),
      STARTUP_WAIT_MS,
      200,
    );
    if (!canActivate || lost()) return;

    const app = resolveApp();
    const previousTab = activeTabId(app, root);
    if (!(await activateTab(app, { root }))) return;
    const isPanelMounted = () => Boolean(
      root ? root.querySelector(PANEL_ROOT_SELECTOR) : readManagerActiveTabId(resolveApp()) === TAB_ID,
    );
    if (!(await waitFor(isPanelMounted, PANEL_MOUNT_WAIT_MS, 100))) return;

    // 面板挂载成功后保持租约直至页面关闭，防止新开的 ComfyUI 标签页重复抢连画布桥。
    keepLease = true;

    // Give the panel time to perform its own hello/connection handshake.  It
    // remains alive after the sidebar switches back, so this is not a deadline
    // for the bridge itself.
    await sleep(CONNECT_SETTLE_MS);
    if (previousTab && previousTab !== TAB_ID) {
      await restoreTab(resolveApp(), previousTab, { root });
    }
  } finally {
    if (!keepLease) lease.release();
  }
}

let autostartStarted = false;
const defaultRegisterState = { registered: false, pending: false };

function startAutostartOnce() {
  if (autostartStarted) return;
  autostartStarted = true;
  void autostartOnce();
}

/** 向 ComfyUI 前端注册扩展（app 未就绪时有限次退避重试，达到上限安全退出不无限空转）。 */
export function register({
  getApp = resolveApp,
  maxAttempts = MAX_REGISTER_ATTEMPTS,
  retryIntervalMs = REGISTER_RETRY_INTERVAL_MS,
  schedule = setTimeout,
  onStart = startAutostartOnce,
  state = defaultRegisterState,
} = {}) {
  if (state.registered || state.pending) return state.registered;
  const run = (attempt) => {
    if (state.registered) {
      state.pending = false;
      return true;
    }
    const app = getApp();
    if (!app?.registerExtension) {
      if (attempt >= maxAttempts) {
        state.pending = false;
        return false;
      }
      state.pending = true;
      schedule(() => { void run(attempt + 1); }, retryIntervalMs);
      return null;
    }
    state.pending = false;
    state.registered = true;
    app.registerExtension({
      name: "comfyui-workbench.autostart",
      async setup() {
        onStart();
      },
    });
    // ComfyUI 新版前端中若本扩展稍晚到达、框架 setup() 波次已过，
    // 侧栏 API 已经在线时主动幂等补触发一次，避免永远等不到 setup() 回调。
    if (app.extensionManager?.registerSidebarTab || app.extensionManager?.sidebarTab) {
      schedule(onStart, 0);
    }
    return true;
  };
  return run(0);
}

// 全局防重标记：避免老环境同时残留旧版独立 comfyui-workbench-autostart 时重复注册。
const GLOBAL_REGISTERED_KEY = "__COMFYUI_WORKBENCH_AUTOSTART_REGISTERED__";

if (typeof window !== "undefined" && typeof document !== "undefined") {
  if (!globalThis[GLOBAL_REGISTERED_KEY]) {
    globalThis[GLOBAL_REGISTERED_KEY] = true;
    register();
  }
}
