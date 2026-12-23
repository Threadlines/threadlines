/*
 * Threadlines phone alerts.
 *
 * Push only, on purpose: there is no fetch handler, so this worker never
 * serves, caches or intercepts the app; every page and request still comes
 * from the network as before. It shows alerts and switches an open window to
 * their thread without reloading. The one thing it keeps in the Cache API is
 * which "once" alerts it showed lately.
 *
 * Alerts arrive as:
 *   { "notification": { "title", "body", "navigate", "alertId"?, "once"? } }
 * With "once", several computers may send the same alertId, minutes or hours
 * apart: only the first makes a sound.
 * Routing all platforms (including iOS 18.4+ Home Screen web apps) through
 * this worker keeps per-thread tag replacement, duplicate-retry suppression,
 * and in-app thread switching working without reloading the web app.
 */
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

/** `url` when it is a page of this app, else null. */
function sameOrigin(url) {
  if (typeof url !== "string" || !url) return null;
  try {
    const parsed = new URL(url, self.location.origin);
    return parsed.origin === self.location.origin ? parsed.href : null;
  } catch {
    return null;
  }
}

function readAlert(event) {
  try {
    const notification = event.data && event.data.json().notification;
    if (notification && typeof notification.title === "string") return notification;
  } catch {
    // Not JSON: show the generic alert below.
  }
  return null;
}

const GET_NOTIFICATIONS_TIMEOUT_MS = 250;
// WebKit enforces a 2-second service-worker user gesture lifetime for focus()
// and openWindow(). Keep the shared budget well below that so openWindow()
// still runs inside the gesture even if an existing window stalls.
const GESTURE_BUDGET_MS = 1500;
const PER_WINDOW_FOCUS_MS = 300;
const PER_WINDOW_ACK_MS = 1000;
const RECENT_ALERT_TTL_MS = 10 * 60 * 1000;
const RECENT_ALERT_MAX_ENTRIES = 200;

const ONCE_CACHE = "threadlines-alerts-shown-once";
const ONCE_TTL_MS = 3 * 60 * 60 * 1000;
const ONCE_TIMEOUT_MS = 250;

/** Recent alertIds shown by this worker instance, independent of getNotifications(). */
const recentAlertIds = new Map();
let displayOrder = 0;
/** Serializes display decisions per tag so simultaneous duplicates cannot both buzz. */
const pendingDisplayByTag = new Map();

function pruneRecentAlerts(now) {
  for (const [id, { shownAt }] of recentAlertIds) {
    if (now - shownAt > RECENT_ALERT_TTL_MS) recentAlertIds.delete(id);
  }
  while (recentAlertIds.size > RECENT_ALERT_MAX_ENTRIES) {
    const oldest = recentAlertIds.keys().next().value;
    if (oldest === undefined) break;
    recentAlertIds.delete(oldest);
  }
}

function rememberAlert(alertId, now) {
  if (alertId === null) return;
  recentAlertIds.delete(alertId);
  recentAlertIds.set(alertId, { shownAt: now, order: ++displayOrder });
  pruneRecentAlerts(now);
}

/** Where a "once" alert is remembered: the address is the whole record. */
const onceUrl = (alertId, shownAt) =>
  `${self.location.origin}/alerts-shown-once/${encodeURIComponent(alertId)}?at=${shownAt}`;

/** Whether a "once" alert was shown lately, also by an earlier instance of this worker. */
async function wasShownOnce(alertId, now) {
  const look = async () => {
    const cache = await self.caches.open(ONCE_CACHE);
    const { pathname } = new URL(onceUrl(alertId, 0));
    let shown = false;
    for (const request of await cache.keys()) {
      const url = new URL(request.url);
      if (Math.abs(now - Number(url.searchParams.get("at"))) >= ONCE_TTL_MS) {
        await cache.delete(request);
      } else if (url.pathname === pathname) {
        shown = true;
      }
    }
    return shown;
  };
  try {
    return await withTimeout(look(), ONCE_TIMEOUT_MS, false);
  } catch {
    return false;
  }
}

async function rememberShownOnce(alertId, now) {
  const save = async () => {
    const cache = await self.caches.open(ONCE_CACHE);
    await cache.put(onceUrl(alertId, now), new Response(""));
  };
  try {
    await withTimeout(save(), ONCE_TIMEOUT_MS, undefined);
  } catch {
    // It may make a sound again.
  }
}

function withTimeout(promise, ms, fallback) {
  if (ms <= 0) return Promise.resolve(fallback);
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

async function notificationsForTag(tag) {
  if (typeof self.registration.getNotifications !== "function") return [];
  try {
    const existing = await withTimeout(
      self.registration.getNotifications({ tag }),
      GET_NOTIFICATIONS_TIMEOUT_MS,
      [],
    );
    // Some engines ignore the tag filter. Never close another thread's alert.
    return Array.isArray(existing) ? existing.filter((item) => item?.tag === tag) : [];
  } catch {
    return [];
  }
}

function enqueueByTag(tag, task) {
  const previous = pendingDisplayByTag.get(tag) || Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const tracked = next.finally(() => {
    if (pendingDisplayByTag.get(tag) === tracked) {
      pendingDisplayByTag.delete(tag);
    }
  });
  pendingDisplayByTag.set(tag, tracked);
  return tracked;
}

async function showAlert(event) {
  const alert = readAlert(event);
  const navigate = sameOrigin(alert && alert.navigate) || self.registration.scope;
  const tag = new URL(navigate).pathname;
  const alertId = alert && typeof alert.alertId === "string" ? alert.alertId : null;
  const once = alertId !== null && alert.once === true;
  await enqueueByTag(tag, async () => {
    const now = Date.now();
    pruneRecentAlerts(now);
    // Best-effort quiet update if a duplicate arrives concurrently or while
    // already showing. Always call showNotification so browsers never count a
    // push as silent (upstream dedup on server/relay is the primary guard).
    const existing = await notificationsForTag(tag);
    const key = alertId === null ? null : JSON.stringify([tag, alertId]);
    const alreadyShowing =
      key !== null &&
      (recentAlertIds.has(key) ||
        existing.some((item) => item.data?.alertId === alertId) ||
        (once && (await wasShownOnce(alertId, now))));
    // A retry of A after B should leave B visible. Keep the newer copy when
    // the system can still supply it, even if the original push was dismissed.
    let newer;
    let order = recentAlertIds.get(key)?.order;
    if (order !== undefined) {
      for (const item of existing) {
        const other = recentAlertIds.get(JSON.stringify([tag, item.data?.alertId]));
        if (
          other &&
          other.order > order &&
          typeof item.title === "string" &&
          sameOrigin(item.data.navigate) === navigate
        ) {
          newer = item;
          order = other.order;
        }
      }
    }
    // Safari may leave two same-tag alerts visible. Close old instances before
    // showing the replacement, since some engines reuse the notification ID.
    for (const item of existing) {
      try {
        item.close();
      } catch {
        // Native replacement may still work.
      }
    }
    await self.registration.showNotification(
      newer?.title ?? (alert ? alert.title : "Threadlines"),
      {
        body: newer?.body ?? (alert && typeof alert.body === "string" ? alert.body : ""),
        // One alert per thread: a newer one replaces the last and still buzzes.
        tag,
        renotify: !alreadyShowing,
        ...(alreadyShowing ? { silent: true } : {}),
        data: newer?.data ?? (alertId !== null ? { navigate, alertId } : { navigate }),
      },
    );
    if (!newer) rememberAlert(key, Date.now());
    if (once && !alreadyShowing) await rememberShownOnce(alertId, Date.now());
  });
}

self.addEventListener("push", (event) => {
  event.waitUntil(showAlert(event));
});

/** Asks an open window to show `url` itself (no reload); true only when it accepts. */
function askToShow(client, url, timeoutMs, requireVisible) {
  if (timeoutMs <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.close();
      resolve(false);
    }, timeoutMs);
    channel.port1.addEventListener("message", (event) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(event.data === true);
    });
    // A port listened to with addEventListener delivers only once started.
    channel.port1.start();
    try {
      client.postMessage(
        {
          type: "threadlines:navigate",
          url,
          expiresAt: Date.now() + timeoutMs,
          requireVisible,
        },
        [channel.port2],
      );
    } catch {
      clearTimeout(timer);
      channel.port1.close();
      resolve(false);
    }
  });
}

function clientPriority(client) {
  if (client.focused) return 0;
  if (client.visibilityState === "visible") return 1;
  return 2;
}

let latestTap = 0;

async function openAlert(url) {
  const tap = ++latestTap;
  const deadline = Date.now() + GESTURE_BUDGET_MS;
  const remaining = () => deadline - Date.now();
  const windows = await withTimeout(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).catch(() => []),
    Math.min(remaining(), 500),
    [],
  );
  const sameOriginWindows = Array.isArray(windows)
    ? windows
        .filter((client) => sameOrigin(client.url) !== null)
        .sort((a, b) => clientPriority(a) - clientPriority(b))
    : [];

  let activeForegroundClient = null;
  for (const client of sameOriginWindows) {
    if (tap !== latestTap) return;
    if (remaining() <= 0) break;
    let inForeground = Boolean(client.focused || client.visibilityState === "visible");
    // Skip focus() when the window is already focused so a slow or rejected
    // iOS focus() call cannot burn the gesture budget before postMessage.
    if (!client.focused && "focus" in client) {
      try {
        const focused = await withTimeout(
          Promise.resolve(client.focus()).then(
            () => true,
            () => false,
          ),
          Math.min(remaining(), PER_WINDOW_FOCUS_MS),
          false,
        );
        if (focused) inForeground = true;
      } catch {
        // A Home Screen app may resume even if focus() rejects.
      }
    }
    if (tap !== latestTap) return;
    if (inForeground) activeForegroundClient = client;
    const ackBudget = Math.min(remaining(), PER_WINDOW_ACK_MS);
    if (ackBudget <= 0) break;
    // A hidden client may become visible after focus timed out. Its listener
    // waits for visibility before accepting, within this same deadline.
    if (await askToShow(client, url, ackBudget, !inForeground)) return;
  }

  if (tap !== latestTap) return;
  if (activeForegroundClient && "navigate" in activeForegroundClient) {
    try {
      // A timeout cannot cancel a document navigation. A slow load must not
      // also create a second window. Only a definite failure needs fallback.
      const result = await withTimeout(
        activeForegroundClient.navigate(url),
        Math.max(remaining(), 250),
        "pending",
      );
      if (result !== null) return;
    } catch {
      // The client disappeared before it could navigate.
    }
  }
  if (tap === latestTap) await self.clients.openWindow(url);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = sameOrigin(data.navigate) || self.registration.scope;
  event.waitUntil(openAlert(url));
});
