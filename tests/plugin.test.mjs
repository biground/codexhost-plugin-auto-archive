import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  activate,
  DEFAULT_SETTINGS as BACKEND_DEFAULT_SETTINGS,
  evaluateThread,
  extractGroupMemberThreads,
  isRetryableCatalogError,
  normalizeSettings,
  readAllActiveThreads,
  readAllArchivedThreads,
  resolveThreadProject,
} from "../backend/index.mjs";
import {
  consumeNavigationIntent,
  DEFAULT_SETTINGS as SHARED_DEFAULT_SETTINGS,
  publishNavigationIntent,
  subscribeNavigationIntent,
} from "../shared/common.mjs";
import { parseSessionIdFromRowKey } from "../web/index.mjs";
import { DESKTOP_PAGE_ID, mount as mountWidget, openPluginPage, resolveWidgetClickTarget } from "../widget/index.mjs";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const CODEXHOST_CONTRACTS = path.resolve(
  PLUGIN_ROOT,
  "..",
  "agy-background-wake",
  "packages",
  "shared-contracts",
  "dist",
  "host-extensions.js",
);
const CODEXHOST_PKG_FILES = path.resolve(
  PLUGIN_ROOT,
  "..",
  "agy-background-wake",
  "packages",
  "harness-plugin-files",
  "dist",
  "host-extension-package.js",
);

test("manifest.json passes CodexHost official v2 schema and package validation", async () => {
  const { parseHostExtensionManifest } = await import(`file:///${CODEXHOST_CONTRACTS.replaceAll("\\", "/")}`);
  const { readLocalHostPackage, indexHostPackage, readHostManifest, validateHostPackageEntries } =
    await import(`file:///${CODEXHOST_PKG_FILES.replaceAll("\\", "/")}`);

  const rawManifest = JSON.parse(await readFile(path.join(PLUGIN_ROOT, "manifest.json"), "utf8"));
  const parsed = parseHostExtensionManifest(rawManifest);
  assert.equal(parsed.state, "valid", parsed.state === "valid" ? "" : parsed.error);

  // Stage only packaged files (mirroring ZIP contents) and run official package validator
  const stageDir = await mkdtemp(path.join(os.tmpdir(), "aag-pkg-"));
  try {
    const manifest = parsed.manifest;
    const filesToCopy = [
      "manifest.json",
      "README.md",
      "LICENSE",
      manifest.icon,
      ...(manifest.screenshots ?? []),
      manifest.page.entry,
      manifest.page.style,
      manifest.widget.entry,
      manifest.widget.style,
      manifest.desktop.script,
      manifest.desktop.style,
      manifest.web.entry,
      manifest.web.style,
      manifest.backend.entry,
      "shared/common.mjs",
    ];
    for (const rel of filesToCopy) {
      const target = path.join(stageDir, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, await readFile(path.join(PLUGIN_ROOT, rel)));
    }
    const pkgFiles = await readLocalHostPackage(stageDir);
    const { digest } = indexHostPackage(pkgFiles);
    assert.match(digest, /^[a-f0-9]{64}$/u);
    const read = (resource) => {
      const buf = pkgFiles.get(resource);
      assert.ok(buf, `Missing resource in staged package: ${resource}`);
      return buf;
    };
    const loadedManifest = await readHostManifest(read);
    assert.equal(loadedManifest.id, "auto-archive-guard");
    const artwork = await validateHostPackageEntries(loadedManifest, read);
    assert.equal(artwork.icon.mime, "image/png");
    assert.equal(artwork.screenshots.length, 1);
    assert.equal(artwork.screenshots[0].mime, "image/png");
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
});

test("evaluateThread handles expiration, protection, running, and pinned guards", () => {
  const nowMs = Date.UTC(2026, 10, 24, 12, 0, 0);
  const settings = normalizeSettings({ retentionDays: 14, skipPinned: true });
  const base = {
    nowMs,
    settings,
    protectedSet: new Set(["t-protected"]),
    pinnedSet: new Set(["t-pinned"]),
    treeNodes: { "t-running": { status: "running", archived: false } },
    ownershipMap: new Map(),
  };

  const oldSec = Math.floor((nowMs - 20 * 86400_000) / 1000);
  const freshSec = Math.floor((nowMs - 3 * 86400_000) / 1000);

  const expired = evaluateThread({ id: "t-expired", name: "Old", updatedAt: oldSec }, base);
  assert.equal(expired.eligible, true);
  assert.equal(expired.skipReason, null);

  const kept = evaluateThread({ id: "t-protected", name: "Protected", updatedAt: oldSec }, base);
  assert.equal(kept.eligible, false);
  assert.equal(kept.skipReason, "protected");

  const pinned = evaluateThread({ id: "t-pinned", name: "Pinned", updatedAt: oldSec }, base);
  assert.equal(pinned.eligible, false);
  assert.equal(pinned.skipReason, "pinned");

  const running = evaluateThread({ id: "t-running", name: "Running", updatedAt: oldSec }, base);
  assert.equal(running.eligible, false);
  assert.equal(running.skipReason, "running");

  const fresh = evaluateThread({ id: "t-fresh", name: "Fresh", updatedAt: freshSec }, base);
  assert.equal(fresh.eligible, false);
  assert.equal(fresh.skipReason, "fresh");
});

test("backend archives only unprotected expired threads via local Host HTTP RPC and supports restore + protect", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "aag-host-"));
  const clientHostsDir = path.join(tempRoot, "client-hosts");
  const extensionDataDir = path.join(tempRoot, "host-extension-data", "auto-archive-guard");
  await mkdir(clientHostsDir, { recursive: true });
  await mkdir(extensionDataDir, { recursive: true });

  const nowMs = Date.UTC(2026, 10, 24, 12, 0, 0);
  const oldSec = Math.floor((nowMs - 45 * 86400_000) / 1000);
  const freshSec = Math.floor((nowMs - 2 * 86400_000) / 1000);

  const archivedCalls = [];
  const unarchivedCalls = [];
  const token = "test-secret-token";

  const threads = [
    { id: "thr-old-1", name: "Old Session 1", updatedAt: oldSec, status: { type: "idle" } },
    { id: "thr-old-guarded", name: "Guarded Session", updatedAt: oldSec, status: { type: "idle" } },
    { id: "thr-old-running", name: "Running Session", updatedAt: oldSec, status: { type: "active" } },
    { id: "thr-old-pinned", name: "Pinned Session", updatedAt: oldSec, isPinned: true, status: { type: "idle" } },
    { id: "thr-fresh", name: "Fresh Session", updatedAt: freshSec, status: { type: "idle" } },
  ];

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: -32001, message: "Unauthorized" } }));
      return;
    }
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      let result = {};
      if (body.method === "codexhost/thread/catalog/read") {
        const active = threads.filter((t) => !archivedCalls.includes(t.id));
        result = {
          threads: active,
          ownership: active.map((t) => ({ threadId: t.id, owner: "external", harnessId: "antigravity" })),
          archivedThreadIds: archivedCalls,
          officialCursor: { live: null },
        };
      } else if (body.method === "codexhost/thread/pins/list") {
        result = { threadIds: ["thr-old-pinned"] };
      } else if (body.method === "codexhost/thread/tree/snapshot") {
        result = { nodes: {} };
      } else if (body.method === "thread/archive") {
        archivedCalls.push(body.params.threadId);
        result = { archived: true };
      } else if (body.method === "thread/unarchive") {
        unarchivedCalls.push(body.params.threadId);
        const idx = archivedCalls.indexOf(body.params.threadId);
        if (idx >= 0) archivedCalls.splice(idx, 1);
        result = { unarchived: true };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await writeFile(
    path.join(clientHostsDir, `host-${process.pid}-11111111-2222-4333-8444-555555555555.json`),
    JSON.stringify({
      version: 1,
      owner: "service",
      pid: process.pid,
      port,
      token,
      startedAt: nowMs,
      epoch: "11111111-2222-4333-8444-555555555555",
    }),
  );

  let storedSettings = {
    enabled: true,
    retentionDays: 3,
    dateField: "updatedAt",
    checkIntervalMinutes: 1440,
    graceMinutes: 30,
    skipPinned: true,
    showWidget: true,
  };
  let currentNow = nowMs;
  const handlers = new Map();
  const dispose = await activate(
    {
      extensionId: "auto-archive-guard",
      extensionDir: PLUGIN_ROOT,
      dataDir: extensionDataDir,
      readSettings: async () => structuredClone(storedSettings),
      writeSettings: async (values) => {
        storedSettings = structuredClone(values);
        return structuredClone(storedSettings);
      },
      handle: (method, fn) => handlers.set(method, fn),
    },
    { autoSchedule: false, now: () => currentNow },
  );

  try {
    // 1. Auto scan with 30m grace delay queues expired threads without archiving immediately
    const firstAuto = await handlers.get("runSweep")({ dryRun: false, trigger: "auto" });
    assert.equal(firstAuto.archivedCount, 0);
    assert.equal(firstAuto.queuedCount, 2);
    assert.deepEqual(archivedCalls, []);

    // 2. User protects thr-old-guarded during the 30-minute grace window
    const toggleRes = await handlers.get("toggleProtect")({
      threadId: "thr-old-guarded",
      protected: true,
      title: "Guarded Session",
    });
    assert.equal(toggleRes.protected, true);
    assert.deepEqual(toggleRes.protectedThreadIds, ["thr-old-guarded"]);

    // 3. Before 30m elapses (at +15m), still nothing archived
    currentNow = nowMs + 15 * 60_000;
    const midAuto = await handlers.get("runSweep")({ dryRun: false, trigger: "auto" });
    assert.equal(midAuto.archivedCount, 0);
    assert.deepEqual(archivedCalls, []);

    // 4. Dry run sees only thr-old-1
    const dryRes = await handlers.get("runSweep")({ dryRun: true });
    assert.equal(dryRes.eligibleCount, 1);
    assert.equal(dryRes.candidates[0].id, "thr-old-1");
    assert.deepEqual(archivedCalls, []);

    // 5. After 31 minutes, auto sweep archives only unprotected thr-old-1
    currentNow = nowMs + 31 * 60_000;
    const dueAuto = await handlers.get("runSweep")({ dryRun: false, trigger: "auto" });
    assert.equal(dueAuto.archivedCount, 1);
    assert.deepEqual(archivedCalls, ["thr-old-1"]);

    // 6. History recorded thr-old-1
    const state = await handlers.get("getState")();
    assert.equal(state.hostConnected, true);
    assert.equal(state.history.length, 1);
    assert.equal(state.history[0].threadId, "thr-old-1");

    // 7. Restore and protect thr-old-1
    const restoreRes = await handlers.get("unarchiveThread")({
      threadId: "thr-old-1",
      title: "Old Session 1",
      protect: true,
    });
    assert.equal(restoreRes.restored, true);
    assert.deepEqual(unarchivedCalls, ["thr-old-1"]);
    assert.ok(restoreRes.protectedThreadIds.includes("thr-old-1"));

    // 8. Next sweep archives nothing now
    const sweepAgain = await handlers.get("runSweep")({ dryRun: false, trigger: "manual" });
    assert.equal(sweepAgain.archivedCount, 0);
  } finally {
    await dispose();
    server.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("parseSessionIdFromRowKey accurately extracts Web session IDs and ignores non-session rows", () => {
  assert.equal(parseSessionIdFromRowKey("session:abc-123"), "abc-123");
  assert.equal(parseSessionIdFromRowKey("recent:def-456"), "def-456");
  assert.equal(parseSessionIdFromRowKey("linked:C:\\work\\proj:ghi-789"), "ghi-789");
  assert.equal(parseSessionIdFromRowKey("workspace:ws-1"), null);
  assert.equal(parseSessionIdFromRowKey("section:pinned"), null);
  assert.equal(parseSessionIdFromRowKey("overflow:flat"), null);
  assert.equal(parseSessionIdFromRowKey(""), null);
});

test("resolveThreadProject matches explicit assignments, longest rootPath prefix, and respects projectless", () => {
  const workspace = {
    projects: [
      { id: "p-root", name: "Workspace", rootPaths: ["C:\\work"] },
      { id: "p-sub", name: "CodexHost", rootPaths: ["C:\\work\\codex-host"] },
    ],
    assignments: { "t-assigned": "p-root" },
    projectlessSet: new Set(["t-projectless"]),
  };

  assert.deepEqual(
    resolveThreadProject({ id: "t-assigned", cwd: "C:\\work\\codex-host" }, workspace),
    { projectId: "p-root", projectName: "Workspace" },
  );
  assert.deepEqual(
    resolveThreadProject({ id: "t-sub", cwd: "c:\\work\\codex-host\\packages" }, workspace),
    { projectId: "p-sub", projectName: "CodexHost" },
  );
  assert.deepEqual(
    resolveThreadProject({ id: "t-projectless", cwd: "C:\\work\\codex-host" }, workspace),
    { projectId: null, projectName: "" },
  );
  assert.deepEqual(
    resolveThreadProject({ id: "t-unknown", cwd: "D:\\other" }, workspace),
    { projectId: null, projectName: "" },
  );
});

test("showWidget defaults to false across manifest, shared defaults, and backend defaults", async () => {
  const rawManifest = JSON.parse(await readFile(path.join(PLUGIN_ROOT, "manifest.json"), "utf8"));
  const showWidgetSchema = rawManifest.settingsSchema.find((item) => item.key === "showWidget");
  assert.ok(showWidgetSchema);
  assert.equal(showWidgetSchema.default, false);
  assert.equal(SHARED_DEFAULT_SETTINGS.showWidget, false);
  assert.equal(BACKEND_DEFAULT_SETTINGS.showWidget, false);
  assert.equal(normalizeSettings({}).showWidget, false);
  assert.equal(normalizeSettings({ showWidget: true }).showWidget, true);
});

test("resolveWidgetClickTarget routes to expiring when pending/expired exists and home otherwise", () => {
  assert.equal(resolveWidgetClickTarget({ expiredCount: 3, pendingCount: 0 }), "expiring");
  assert.equal(resolveWidgetClickTarget({ expiredCount: 0, pendingCount: 2 }), "expiring");
  assert.equal(resolveWidgetClickTarget({ expiredCount: 2, pendingCount: 1 }), "expiring");
  assert.equal(resolveWidgetClickTarget({ expiredCount: 0, pendingCount: 0 }), "home");
  assert.equal(resolveWidgetClickTarget(null), "home");
});

test("navigation intent publishes, consumes once, expires stale entries, and notifies subscribers", () => {
  const map = new Map();
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
  const listeners = new Map();
  const win = {
    sessionStorage: storage,
    CustomEvent: class FakeCustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
    dispatchEvent(event) {
      listeners.get(event.type)?.(event);
    },
  };

  // Cold-open path: publish then consume once
  publishNavigationIntent("expiring", { win, storage, now: 10_000, BroadcastChannel: null });
  assert.equal(consumeNavigationIntent({ win, storage, now: 12_000 }), "expiring");
  assert.equal(consumeNavigationIntent({ win, storage, now: 12_000 }), null);

  // Stale intent expires
  publishNavigationIntent("home", { win, storage, now: 10_000, BroadcastChannel: null });
  assert.equal(consumeNavigationIntent({ win, storage, now: 30_000, maxAgeMs: 15_000 }), null);

  // Live subscriber receives event immediately and clears stored intent
  const received = [];
  const ac = new AbortController();
  subscribeNavigationIntent((view) => received.push(view), ac.signal, {
    win,
    storage,
    BroadcastChannel: null,
  });
  publishNavigationIntent("expiring", { win, storage, now: 50_000, BroadcastChannel: null });
  publishNavigationIntent("home", { win, storage, now: 51_000, BroadcastChannel: null });
  assert.deepEqual(received, ["expiring", "home"]);
  assert.equal(consumeNavigationIntent({ win, storage, now: 51_500 }), null);
  ac.abort();
});

test("openPluginPage handles Desktop (active, direct, deferred) and Web (active, tab, sidebar)", async () => {
  // Desktop: already active on plugin page
  {
    const calls = [];
    const res = openPluginPage({
      hostTarget: "desktop",
      win: {
        __codexhostSettingsShellV1: {
          open: true,
          activePageId: DESKTOP_PAGE_ID,
          openSettings: (...args) => {
            calls.push(args);
            return true;
          },
        },
      },
    });
    assert.equal(res.opened, true);
    assert.equal(res.mode, "desktop-active");
    assert.equal(calls.length, 0);
  }

  // Desktop: direct open succeeds
  {
    const openedPages = [];
    const res = openPluginPage({
      hostTarget: "desktop",
      win: {
        __codexhostSettingsShellV1: {
          open: false,
          activePageId: "general",
          openSettings: (_opener, pageId) => {
            openedPages.push(pageId);
            return pageId === DESKTOP_PAGE_ID;
          },
        },
      },
    });
    assert.equal(res.opened, true);
    assert.equal(res.mode, "desktop-direct");
    assert.deepEqual(openedPages, [DESKTOP_PAGE_ID]);
  }

  // Desktop: cold start falls back to desktop-extensions then navigates once synced
  {
    const openedPages = [];
    const navigated = [];
    let ready = false;
    const ac = new AbortController();
    const res = openPluginPage({
      hostTarget: "desktop",
      signal: ac.signal,
      pollIntervalMs: 10,
      maxAttempts: 10,
      win: {
        __codexhostSettingsShellV1: {
          open: false,
          activePageId: "general",
          openSettings: (_opener, pageId) => {
            openedPages.push(pageId);
            if (pageId === "desktop-extensions") {
              setTimeout(() => {
                ready = true;
              }, 15);
              return true;
            }
            return false;
          },
          navigateToPage: (pageId) => {
            navigated.push(pageId);
            return ready && pageId === DESKTOP_PAGE_ID;
          },
        },
      },
    });
    assert.equal(res.opened, true);
    assert.equal(res.mode, "desktop-deferred");
    assert.deepEqual(openedPages, [DESKTOP_PAGE_ID, "desktop-extensions"]);
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(navigated.includes(DESKTOP_PAGE_ID));
    ac.abort();
  }

  // Web: already active page
  {
    const res = openPluginPage({
      hostTarget: "web",
      win: {},
      doc: {
        querySelector: (sel) => (sel === '[data-host-extension-page="auto-archive-guard"]' ? {} : null),
      },
    });
    assert.equal(res.opened, true);
    assert.equal(res.mode, "web-active");
  }

  // Web: clicks sidebar Plugins button then selects plugin tab when rendered
  {
    let sidebarClicked = false;
    let tabClicked = false;
    let tabMounted = false;
    const ac = new AbortController();
    const tabBtn = { click: () => { tabClicked = true; } };
    const sidebarBtn = {
      click: () => {
        sidebarClicked = true;
        setTimeout(() => {
          tabMounted = true;
        }, 15);
      },
    };
    const res = openPluginPage({
      hostTarget: "web",
      win: {},
      signal: ac.signal,
      pollIntervalMs: 10,
      maxAttempts: 10,
      doc: {
        querySelector: (sel) => {
          if (sel.includes("-page-auto-archive-guard")) return tabMounted ? tabBtn : null;
          if (sel.includes('aria-label="插件"')) return sidebarBtn;
          return null;
        },
        querySelectorAll: () => [],
      },
    });
    assert.equal(res.opened, true);
    assert.equal(res.mode, "web-sidebar");
    assert.equal(sidebarClicked, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(tabClicked, true);
    ac.abort();
  }
});

test("widget stays hidden by default and only renders & navigates when showWidget is enabled", async () => {
  const storageMap = new Map();
  const winEvents = [];
  const fakeWindow = {
    sessionStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    CustomEvent: class FakeCustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    dispatchEvent: (ev) => winEvents.push(ev),
    addEventListener: () => {},
    removeEventListener: () => {},
    __codexhostSettingsShellV1: {
      open: false,
      activePageId: "general",
      opened: [],
      openSettings(_opener, pageId) {
        this.opened.push(pageId);
        return true;
      },
    },
  };

  let clickHandler = null;
  let renderedHtml = "";
  let replacedCount = 0;
  const fakeRoot = {
    ownerDocument: { defaultView: fakeWindow },
    replaceChildren() {
      renderedHtml = "";
      clickHandler = null;
      replacedCount += 1;
    },
    set innerHTML(val) {
      renderedHtml = val;
    },
    get innerHTML() {
      return renderedHtml;
    },
    querySelector(sel) {
      if (sel === "[data-w-open]" && renderedHtml.includes("data-w-open")) {
        return {
          addEventListener(type, fn) {
            if (type === "click") clickHandler = fn;
          },
        };
      }
      return null;
    },
  };

  let backendCalls = 0;
  let expiredCount = 2;
  let storageListener = null;
  const ac = new AbortController();
  const cleanup = await mountWidget(fakeRoot, {
    locale: "zh-CN",
    hostTarget: "desktop",
    signal: ac.signal,
    onLocaleChange: () => () => {},
    storage: {
      get: async () => ({}),
      onChange: (fn) => {
        storageListener = fn;
        return () => {};
      },
    },
    backend: {
      invoke: async () => {
        backendCalls += 1;
        return {
          settings: { showWidget: true, enabled: true, retentionDays: 3 },
          stats: { totalActive: 5, expiredCount, pendingCount: 0, protectedActiveCount: 1 },
        };
      },
    },
  });

  try {
    // Default showWidget: false -> nothing rendered, no backend polling
    assert.equal(renderedHtml, "");
    assert.ok(replacedCount >= 1);
    assert.equal(backendCalls, 0);

    // Enabling showWidget renders the pill and syncs backend state
    storageListener({ showWidget: true, enabled: true, retentionDays: 3 });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(renderedHtml.includes("aag-widget-pill"));
    assert.ok(renderedHtml.includes("aag-pill-badge"));
    assert.ok(typeof clickHandler === "function");

    // Clicking when expiredCount > 0 routes to "expiring" and opens plugin page
    clickHandler();
    assert.equal(consumeNavigationIntent({ win: fakeWindow }), "expiring");
    assert.equal(fakeWindow.__codexhostSettingsShellV1.opened.at(-1), DESKTOP_PAGE_ID);

    // When expiredCount becomes 0, clicking routes to "home"
    expiredCount = 0;
    storageListener({ showWidget: true, enabled: true, retentionDays: 3 });
    // Trigger syncState via protected change isn't needed; re-enable toggle forces sync
    storageListener({ showWidget: false });
    assert.equal(renderedHtml, "");
    storageListener({ showWidget: true, enabled: true, retentionDays: 3 });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(!renderedHtml.includes("aag-pill-badge"));
    clickHandler();
    assert.equal(consumeNavigationIntent({ win: fakeWindow }), "home");
  } finally {
    ac.abort();
    cleanup();
  }
});

test("catalog pagination retries transient page-0 timeout and gracefully stops on deeper-page timeouts", async () => {
  const timeoutErr = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  assert.equal(isRetryableCatalogError(timeoutErr), true);
  assert.equal(isRetryableCatalogError(new Error("Thread catalog aggregation failed")), true);
  assert.equal(isRetryableCatalogError(new Error("Unauthorized")), false);

  // Page 0 fails once with TimeoutError then succeeds; page 1 times out -> graceful partial result
  let page0Calls = 0;
  let page1Calls = 0;
  const activeRes = await readAllActiveThreads(
    {
      request: async (method, params) => {
        if (method === "codexhost/thread/pins/list") return { threadIds: [] };
        if (method === "codexhost/thread/tree/snapshot") return { nodes: {} };
        if (method === "codexhost/thread/catalog/read") {
          if (!params?.officialCursor?.live) {
            page0Calls += 1;
            if (page0Calls === 1) throw timeoutErr;
            return {
              threads: [{ id: "t-1", name: "Recent", updatedAt: 1_700_000_000 }],
              ownership: [{ threadId: "t-1", owner: "codex" }],
              archivedThreadIds: [],
              officialCursor: { live: "cursor-page-1" },
            };
          }
          page1Calls += 1;
          throw timeoutErr;
        }
        return {};
      },
    },
    { retryDelayMs: 5 },
  );
  assert.equal(page0Calls, 2);
  assert.equal(page1Calls, 1);
  assert.equal(activeRes.truncated, true);
  assert.equal(activeRes.threads.length, 1);
  assert.equal(activeRes.threads[0].id, "t-1");

  // Archived catalog also gracefully stops on page > 0 timeout
  let archPage1Calls = 0;
  const archivedRes = await readAllArchivedThreads(
    {
      request: async (_method, params) => {
        if (!params?.officialCursor?.archived) {
          return {
            threads: [{ id: "a-1", name: "Old Archived", updatedAt: 1_600_000_000 }],
            ownership: [{ threadId: "a-1", owner: "codex" }],
            archivedThreadIds: ["a-1"],
            officialCursor: { live: null, archived: "arch-cursor-1" },
          };
        }
        archPage1Calls += 1;
        throw new Error("Thread catalog aggregation failed");
      },
    },
    { retryDelayMs: 5 },
  );
  assert.equal(archPage1Calls, 1);
  assert.equal(archivedRes.truncated, true);
  assert.equal(archivedRes.threads.length, 1);
  assert.equal(archivedRes.threads[0].id, "a-1");
});

test("v0.28.0-v0.29.2 compatibility: prefers recencyAt with updatedAt fallback and expands collapsed v0.29 sidebar nav", async () => {
  const nowMs = Date.UTC(2026, 10, 29, 12, 0, 0);
  const fiveDaysAgoSec = Math.floor((nowMs - 5 * 86_400_000) / 1000);
  const oneHourAgoSec = Math.floor((nowMs - 3_600_000) / 1000);
  const settings = normalizeSettings({ retentionDays: 3, dateField: "updatedAt" });

  // v0.29.x: metadata touch bumps updatedAt, but recencyAt stays 5 days old -> eligible for archive
  const v29Thread = evaluateThread(
    { id: "v29-stale", title: "Renamed Old Thread", updatedAt: oneHourAgoSec, recencyAt: fiveDaysAgoSec },
    { nowMs, settings, protectedSet: new Set(), pinnedSet: new Set(), treeNodes: {}, ownershipMap: new Map() },
  );
  assert.equal(v29Thread.isExpired, true);
  assert.equal(v29Thread.eligible, true);

  // v0.28.x: no recencyAt -> falls back cleanly to updatedAt
  const v28Thread = evaluateThread(
    { id: "v28-fresh", title: "Fresh v0.28 Thread", updatedAt: oneHourAgoSec },
    { nowMs, settings, protectedSet: new Set(), pinnedSet: new Set(), treeNodes: {}, ownershipMap: new Map() },
  );
  assert.equal(v28Thread.isExpired, false);
  assert.equal(v28Thread.eligible, false);

  // v0.29.x collapsed sidebar secondary nav: clicks _panelToggleBtn, then Plugins button, then extension page tab
  let navExpanded = false;
  let pluginsClicked = false;
  let tabMounted = false;
  let tabClicked = false;
  const ac = new AbortController();
  const toggleBtn = { click: () => { navExpanded = true; } };
  const pluginsBtn = {
    click: () => {
      pluginsClicked = true;
      setTimeout(() => { tabMounted = true; }, 10);
    },
  };
  const tabBtn = { click: () => { tabClicked = true; } };

  const res = openPluginPage({
    hostTarget: "web",
    win: {},
    signal: ac.signal,
    pollIntervalMs: 10,
    maxAttempts: 15,
    doc: {
      querySelector: (sel) => {
        if (sel.includes("-page-auto-archive-guard")) return tabMounted ? tabBtn : null;
        if (sel.includes('aria-label="插件"')) return navExpanded ? pluginsBtn : null;
        if (sel.includes("_panelToggleBtn")) return navExpanded ? null : toggleBtn;
        return null;
      },
      querySelectorAll: () => [],
    },
  });
  assert.equal(res.opened, true);
  assert.equal(res.mode, "web-sidebar-expanded");
  assert.equal(navExpanded, true);
  assert.equal(pluginsClicked, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(tabClicked, true);
  ac.abort();
});

test("v0.30.0-v0.31.0 compatibility: excludes v0.31 section management menu and recognizes session section-move items", async () => {
  const { isLikelySessionMenu } = await import("../web/index.mjs");
  const makeMenu = (labels) => ({
    querySelectorAll: () => labels.map((textContent) => ({ textContent })),
  });

  // v0.31.0 custom section "..." menu (Rename section / Delete section) must NOT be treated as a session menu
  assert.equal(isLikelySessionMenu(makeMenu(["Rename section", "Delete section"]), false), false);
  assert.equal(isLikelySessionMenu(makeMenu(["重命名分组", "删除分组"]), false), false);

  // v0.31.0 session menus (including move/remove section items) and v0.30.x session menus remain recognized
  assert.equal(isLikelySessionMenu(makeMenu(["Move to section", "Remove from section", "Rename"]), false), true);
  assert.equal(isLikelySessionMenu(makeMenu(["移至分组", "移出分组", "归档"]), false), true);
  assert.equal(isLikelySessionMenu(makeMenu(["Archive", "Pin", "Rename"]), false), true);
});

test("v0.31.0-v0.32.0 compatibility: excludes v0.32 workspace Default Harness menu, section menus, and dockkit tab menus while keeping v0.31-v0.32 session menus", async () => {
  const { isLikelySessionMenu } = await import("../web/index.mjs");
  const makeMenu = (labels, attrs = {}) => ({
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
    querySelectorAll: () => labels.map((textContent) => ({ textContent })),
  });

  // v0.32.0 workspace menu with Default Harness / Pin workspace must NOT be treated as a session menu
  assert.equal(
    isLikelySessionMenu(makeMenu(["Pin workspace", "Rename", "Default Harness", "Move to section", "Delete"]), false),
    false,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["置顶工作区", "重命名", "默认 Harness", "移动到分区", "删除"]), false),
    false,
  );
  // v0.31-v0.32 Chinese section labels ("分区" / "分组")
  assert.equal(isLikelySessionMenu(makeMenu(["重命名分区", "删除分区"]), false), false);
  // v0.32.0 right-sidebar dockkit bulk-close tab context menu
  assert.equal(
    isLikelySessionMenu(makeMenu(["Close", "Close others", "Close all"], { "data-dockkit-tab-menu": "" }), true),
    false,
  );
  // v0.31-v0.32 session menus remain recognized
  assert.equal(
    isLikelySessionMenu(makeMenu(["置顶会话", "重命名", "移动到分区", "归档会话"]), false),
    true,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["Copy session link", "Move to section", "Archive session"]), false),
    true,
  );
});

test("v0.32.0-v0.33.0 compatibility: excludes v0.33 Group Chat sidebar rows/menus while keeping v0.32-v0.33 session menus", async () => {
  const { isLikelySessionMenu, parseSessionIdFromRowKey } = await import("../web/index.mjs");
  const makeMenu = (labels, attrs = {}) => ({
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
    querySelectorAll: () => labels.map((textContent) => ({ textContent })),
  });

  // v0.33.0 Group Chat row keys must never parse as session IDs
  assert.equal(parseSessionIdFromRowKey("group:room-1"), null);
  assert.equal(parseSessionIdFromRowKey("pinned-group:room-1"), null);
  assert.equal(parseSessionIdFromRowKey("recent-group:room-1"), null);

  // v0.33.0 Group Chat row "..." menus must NOT be treated as session menus
  assert.equal(isLikelySessionMenu(makeMenu(["置顶群聊", "重命名", "删除群聊"]), false), false);
  assert.equal(isLikelySessionMenu(makeMenu(["取消置顶", "重命名", "删除群聊"]), false), false);
  assert.equal(isLikelySessionMenu(makeMenu(["Pin group", "Rename", "Delete group"]), false), false);
  assert.equal(isLikelySessionMenu(makeMenu(["Unpin group", "Rename", "Delete group"]), false), false);

  // v0.33.0 session menu with Copy working directory & v0.32.x session menus remain recognized
  assert.equal(
    isLikelySessionMenu(makeMenu(["复制工作目录", "复制会话链接", "归档会话"]), false),
    true,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["Copy working directory", "Archive"]), false),
    true,
  );
});

test("v0.33.0-v0.34.0 compatibility: extracts clean session title across v0.34 .titleGroup wrapper and guards Desktop group rows", async () => {
  const { extractRowTitle } = await import("../web/index.mjs");
  const desktopSrc = await readFile(path.join(PLUGIN_ROOT, "desktop/index.js"), "utf8");

  // v0.34.0 row wraps role/group prefixes + [data-session-title] inside .titleGroup
  const v34Row = {
    textContent: "[Role] Actual Session Title 2m",
    getAttribute: () => null,
    querySelector: (sel) =>
      sel.includes("[data-session-title]") ? { textContent: "  Actual Session Title  " } : null,
  };
  assert.equal(extractRowTitle(v34Row), "Actual Session Title");

  // v0.33.0 fallback via aria-label when title element is absent
  const v33Row = {
    textContent: "Fallback Row Text",
    getAttribute: (name) => (name === "aria-label" ? "Aria Title" : null),
    querySelector: () => null,
  };
  assert.equal(extractRowTitle(v33Row), "Aria Title");

  // Desktop script clears stale session trigger when interacting with v0.34.0 Desktop group rows or other menus
  assert.match(desktopSrc, /target\.closest\("\[data-group-room-id\]"\)/);
  assert.match(desktopSrc, /\[data-thread-title\], \[data-session-title\]/);
});

test("v0.35.0-v0.36.0 compatibility: excludes Group Composer reply menus & extension sort menus while preserving session menus", async () => {
  const { isLikelySessionMenu } = await import("../web/index.mjs");
  const desktopSrc = await readFile(path.join(PLUGIN_ROOT, "desktop/index.js"), "utf8");
  const makeMenu = (labels, classes = []) => ({
    hasAttribute: () => false,
    classList: { contains: (cls) => classes.includes(cls) },
    querySelectorAll: () => labels.map((textContent) => ({ textContent })),
  });

  // v0.35-v0.36 non-session menus must never receive Keep from Auto-Archive
  assert.equal(
    isLikelySessionMenu(makeMenu(["所有人", "仅记录背景", "固定回复：Coder"]), false),
    false,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["Everyone", "Record only", "Continue last speaker"]), false),
    false,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["Recommended", "Most popular"], ["settings-extensions-menu--sort"]), true),
    false,
  );

  // v0.35-v0.36 session menus (including split view & archive actions) remain recognized
  assert.equal(
    isLikelySessionMenu(makeMenu(["在分屏中打开", "重命名", "归档会话"]), false),
    true,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["Open in Split View", "Archive"]), false),
    true,
  );

  // Desktop script mirrors sort-menu exclusion and non-session overlay trigger resets
  assert.match(desktopSrc, /settings-extensions-menu--sort/);
  assert.match(desktopSrc, /\[data-quota-orb-button\]/);
});

test("v0.36.0-v0.37.1 compatibility: excludes Git commit, sidebar nav visibility, and group member menus while supporting move-to-project and data-sidebar-entry", async () => {
  const { isLikelySessionMenu } = await import("../web/index.mjs");
  const desktopSrc = await readFile(path.join(PLUGIN_ROOT, "desktop/index.js"), "utf8");
  const makeMenu = (labels, opts = {}) => ({
    className: opts.className || "",
    textContent: opts.heading ? `${opts.heading}\n${labels.join("\n")}` : labels.join("\n"),
    hasAttribute: () => false,
    classList: { contains: (cls) => (opts.classes || []).includes(cls) },
    closest: (sel) => (opts.inGit && sel === "[data-git-layout]" ? {} : null),
    querySelectorAll: () => labels.map((textContent) => ({ textContent })),
  });

  // v0.37.0+ non-session menus must never receive Keep from Auto-Archive
  assert.equal(
    isLikelySessionMenu(makeMenu(["提交并推送", "修补上次提交（Amend）"], { className: "_commitMenu_abc" }), true),
    false,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["Commit & Push", "Amend Last Commit"], { inGit: true }), true),
    false,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["导入", "插件"], { heading: "在侧边栏显示" }), false),
    false,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["Import", "Plugins"], { heading: "Show in sidebar" }), false),
    false,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["打开对话", "设为群主", "移除成员"]), false),
    false,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["Open thread", "Set as leader", "Remove member"]), false),
    false,
  );

  // v0.37.0+ session menu with Move to project and v0.36.0 session menus remain recognized
  assert.equal(
    isLikelySessionMenu(makeMenu(["重命名", "移到项目", "归档会话"]), false),
    true,
  );
  assert.equal(
    isLikelySessionMenu(makeMenu(["Move to project", "Archive"]), false),
    true,
  );

  // Widget opens Plugins panel via v0.37.0+ data-sidebar-entry while keeping v0.36.0 aria-label fallback
  let v37Clicked = false;
  const ac = new AbortController();
  const v37Res = openPluginPage({
    hostTarget: "web",
    win: {},
    signal: ac.signal,
    pollIntervalMs: 10,
    maxAttempts: 5,
    doc: {
      querySelector: (sel) => {
        if (sel.includes('data-sidebar-entry="codexhost.plugins"')) {
          return { click: () => { v37Clicked = true; } };
        }
        return null;
      },
      querySelectorAll: () => [],
    },
  });
  assert.equal(v37Res.opened, true);
  assert.equal(v37Res.mode, "web-sidebar");
  assert.equal(v37Clicked, true);
  ac.abort();

  // Desktop script mirrors v0.37.0+ exclusions and non-session trigger resets
  assert.match(desktopSrc, /commitMenu/);
  assert.match(desktopSrc, /\[data-sidebar-entry\]/);
  assert.match(desktopSrc, /\[data-git-layout\]/);
});

test("activate registers handlers immediately without blocking on slow settings IPC and hydrates persisted state before serving", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "aag-fast-activate-"));
  const extensionDataDir = path.join(tempRoot, "host-extension-data", "auto-archive-guard");
  await mkdir(extensionDataDir, { recursive: true });
  await writeFile(
    path.join(extensionDataDir, "protected-threads.json"),
    JSON.stringify({
      threadIds: ["thr-persisted-keep"],
      meta: { "thr-persisted-keep": { title: "Persisted Guarded Thread", addedAt: 1_700_000_000_000 } },
    }),
  );
  await writeFile(
    path.join(extensionDataDir, "archive-history.json"),
    JSON.stringify([
      {
        threadId: "thr-old-hist",
        title: "Old Archived",
        archivedAt: 1_700_000_000_000,
      },
    ]),
  );

  let readSettingsCalls = 0;
  const handlers = new Map();
  const startedAt = Date.now();
  const dispose = await activate(
    {
      extensionId: "auto-archive-guard",
      extensionDir: PLUGIN_ROOT,
      dataDir: extensionDataDir,
      readSettings: async () => {
        readSettingsCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 250));
        return { enabled: true, retentionDays: 3 };
      },
      writeSettings: async (values) => values,
      handle: (method, fn) => handlers.set(method, fn),
    },
    { autoSchedule: true },
  );
  const activateElapsedMs = Date.now() - startedAt;

  try {
    // Must resolve well before the 250ms simulated readSettings delay
    assert.ok(activateElapsedMs < 150, `activate() blocked for ${activateElapsedMs}ms`);
    assert.ok(handlers.has("getProtected"));
    assert.ok(handlers.has("getState"));
    assert.ok(handlers.has("toggleProtect"));

    // Handlers wait for persisted disk state before reading/mutating
    const prot = await handlers.get("getProtected")();
    assert.deepEqual(prot.protectedThreadIds, ["thr-persisted-keep"]);

    const toggled = await handlers.get("toggleProtect")({
      threadId: "thr-second-keep",
      protected: true,
      title: "Second",
    });
    assert.deepEqual(toggled.protectedThreadIds.sort(), ["thr-persisted-keep", "thr-second-keep"]);

    const state = await handlers.get("getState")();
    assert.equal(state.history.length, 1);
    assert.equal(state.history[0].threadId, "thr-old-hist");
    assert.ok(readSettingsCalls >= 1);
  } finally {
    dispose();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("group member threads (active/muted) are skipped from auto-archive while removed members and legacy hosts remain compatible", async () => {
  const extracted = extractGroupMemberThreads({
    rooms: [
      {
        roomId: "room-1",
        title: "Backend Squad",
        members: [
          { memberId: "m-1", threadId: "t-active", status: "active" },
          { memberId: "m-2", threadId: "t-muted", status: "muted" },
          { memberId: "m-3", threadId: "t-removed", status: "removed" },
        ],
      },
      {
        roomId: "room-2",
        title: "Design Review",
        members: [{ memberId: "m-4", threadId: "t-active", status: "active" }],
      },
    ],
  });
  assert.equal(extracted.groupThreadSet.has("t-active"), true);
  assert.equal(extracted.groupThreadSet.has("t-muted"), true);
  assert.equal(extracted.groupThreadSet.has("t-removed"), false);
  assert.deepEqual(extracted.groupTitlesMap.get("t-active"), ["Backend Squad", "Design Review"]);

  const nowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
  const oldSec = Math.floor((nowMs - 10 * 86400_000) / 1000);
  const settings = normalizeSettings({ retentionDays: 3, skipPinned: false, graceMinutes: 0 });
  const evalBase = {
    nowMs,
    settings,
    protectedSet: new Set(),
    pinnedSet: new Set(),
    groupThreadSet: extracted.groupThreadSet,
    groupTitlesMap: extracted.groupTitlesMap,
    treeNodes: {},
    ownershipMap: new Map(),
  };

  const activeEval = evaluateThread({ id: "t-active", name: "Agent A", updatedAt: oldSec }, evalBase);
  assert.equal(activeEval.isGroupMember, true);
  assert.equal(activeEval.eligible, false);
  assert.equal(activeEval.skipReason, "group");
  assert.deepEqual(activeEval.groupTitles, ["Backend Squad", "Design Review"]);

  const mutedEval = evaluateThread({ id: "t-muted", name: "Agent B", updatedAt: oldSec }, evalBase);
  assert.equal(mutedEval.isGroupMember, true);
  assert.equal(mutedEval.eligible, false);
  assert.equal(mutedEval.skipReason, "group");

  const removedEval = evaluateThread({ id: "t-removed", name: "Agent C", updatedAt: oldSec }, evalBase);
  assert.equal(removedEval.isGroupMember, false);
  assert.equal(removedEval.eligible, true);
  assert.equal(removedEval.skipReason, null);

  // End-to-end backend sweep with mock RPC: active/muted group members are never archived
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "aag-group-"));
  const extensionDataDir = path.join(tempRoot, "host-extension-data", "auto-archive-guard");
  await mkdir(extensionDataDir, { recursive: true });

  const archivedCalls = [];
  let groupsShouldFail = false;
  const mockThreads = [
    { id: "t-active", name: "Group Active", updatedAt: oldSec, status: { type: "idle" } },
    { id: "t-muted", name: "Group Muted", updatedAt: oldSec, status: { type: "idle" } },
    { id: "t-removed", name: "Group Removed", updatedAt: oldSec, status: { type: "idle" } },
    { id: "t-solo", name: "Solo Stale", updatedAt: oldSec, status: { type: "idle" } },
  ];
  const rpc = {
    isOnline: async () => true,
    request: async (method, params) => {
      if (method === "codexhost/thread/pins/list") return { threadIds: [] };
      if (method === "codexhost/thread/tree/snapshot") return { nodes: {} };
      if (method === "codexhost/workspace/read") return { projects: [], assignments: {}, projectless: [] };
      if (method === "codexhost/groups/list") {
        if (groupsShouldFail) throw new Error("Unknown method: codexhost/groups/list");
        return {
          rooms: [
            {
              roomId: "room-1",
              title: "Backend Squad",
              members: [
                { memberId: "m-1", threadId: "t-active", status: "active" },
                { memberId: "m-2", threadId: "t-muted", status: "muted" },
                { memberId: "m-3", threadId: "t-removed", status: "removed" },
              ],
            },
          ],
        };
      }
      if (method === "codexhost/thread/catalog/read") {
        const live = mockThreads.filter((t) => !archivedCalls.includes(t.id));
        return {
          threads: live,
          ownership: live.map((t) => ({ threadId: t.id, owner: "codex" })),
          archivedThreadIds: archivedCalls,
          officialCursor: { live: null },
        };
      }
      if (method === "thread/archive") {
        archivedCalls.push(params.threadId);
        return { archived: true };
      }
      return {};
    },
  };

  const handlers = new Map();
  const dispose = await activate(
    {
      extensionId: "auto-archive-guard",
      extensionDir: PLUGIN_ROOT,
      dataDir: extensionDataDir,
      readSettings: async () => ({ enabled: true, retentionDays: 3, graceMinutes: 0 }),
      writeSettings: async (values) => values,
      handle: (method, fn) => handlers.set(method, fn),
    },
    { autoSchedule: false, now: () => nowMs, rpc },
  );

  try {
    const sweepRes = await handlers.get("runSweep")({ dryRun: false, trigger: "manual" });
    assert.equal(sweepRes.archivedCount, 2);
    assert.deepEqual(archivedCalls.sort(), ["t-removed", "t-solo"]);

    // Transient groups/list failure preserves previously known group memberships
    groupsShouldFail = true;
    const secondSweep = await handlers.get("runSweep")({ dryRun: false, trigger: "manual" });
    assert.equal(secondSweep.archivedCount, 0);
    assert.deepEqual(archivedCalls.sort(), ["t-removed", "t-solo"]);

    // Legacy host without groups/list support degrades cleanly on fresh read
    const legacyCatalog = await readAllActiveThreads(rpc);
    assert.equal(legacyCatalog.groupThreadSet.size, 0);
  } finally {
    dispose();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
