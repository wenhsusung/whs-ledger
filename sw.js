/**
 * 智慧記帳本 — Service Worker（離線啟動支援）
 * ---------------------------------------------------------------
 * 用途：讓 App 在「完全沒有網路」時也能從主畫面圖示正常開啟。
 *   - 頁面（HTML）：網路優先。有網路時一律取最新版並更新快取；
 *     網路逾時（3.5 秒）或離線時改用快取版本，不會卡在舊版。
 *   - 同網域圖片（如 apple-touch-icon.png）：先用快取，背景再更新。
 *   - 跨網域請求（GitHub API 同步、Cloudflare Worker 報價等）一律「不攔截、不快取」，
 *     加密同步檔與 Token 絕不會進到快取。
 *
 * 部署：把本檔案上傳到與 index.html「相同的資料夾」（例如 GitHub Pages 儲存庫根目錄），
 *       再於有網路時開啟 App 一次，之後即可離線啟動。
 */
const SW_VERSION = "v3.3.5";
const CACHE_PREFIX = "smart-ledger-shell-";
const CACHE_NAME = CACHE_PREFIX + SW_VERSION;
const NETWORK_TIMEOUT_MS = 3500;

function stripQuery(url) {
  const u = new URL(url, self.location.href);
  u.search = "";
  u.hash = "";
  return u.href;
}

function isHtmlResponse(resp) {
  const type = (resp && resp.headers && resp.headers.get("content-type")) || "";
  return type.includes("text/html");
}

// 經過轉址的回應不能直接拿來回應「頁面導覽」請求（Safari 會報錯），先複製成乾淨的回應再存
async function toCleanResponse(resp) {
  if (!resp.redirected) return resp;
  const body = await resp.blob();
  return new Response(body, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
}

async function cachePage(url) {
  try {
    const resp = await fetch(url, { cache: "no-store", credentials: "same-origin" });
    if (resp.ok && isHtmlResponse(resp)) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(stripQuery(url), await toCleanResponse(resp));
    }
  } catch (e) {
    // 離線或暫時失敗：略過，下次有網路時再快取
  }
}

self.addEventListener("install", (event) => {
  const scope = self.registration.scope;
  event.waitUntil((async () => {
    await Promise.all([cachePage(scope), cachePage(scope + "index.html")]);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const current = await caches.open(CACHE_NAME);
    for (const key of keys) {
      if (key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME) {
        // 新版快取還沒有的頁面，先從舊快取搬過來，避免升級後第一次離線打不開
        const old = await caches.open(key);
        for (const req of await old.keys()) {
          if (!(await current.match(req))) {
            const resp = await old.match(req);
            if (resp) await current.put(req, resp);
          }
        }
        await caches.delete(key);
      }
    }
    await self.clients.claim();
  })());
});

// 頁面註冊完成後會傳來自己的網址，確保實際使用的頁面（不論檔名）一定被快取
self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "CACHE_PAGE" && typeof data.url === "string") {
    const target = new URL(data.url, self.location.href);
    if (target.origin === self.location.origin) {
      event.waitUntil(cachePage(target.href));
    }
  }
});

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("NETWORK_TIMEOUT")), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

async function findCachedPage(req) {
  const cache = await caches.open(CACHE_NAME);
  const scope = self.registration.scope;
  return (await cache.match(stripQuery(req.url))) ||
    (await cache.match(req, { ignoreSearch: true })) ||
    (await cache.match(scope)) ||
    (await cache.match(scope + "index.html"));
}

function offlineFallbackResponse() {
  const html = '<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>智慧記帳本 — 離線</title></head>' +
    '<body style="font-family:-apple-system,sans-serif;padding:32px 20px;color:#0f172a;background:#f8fafc;">' +
    '<h2>📴 目前沒有網路連線</h2>' +
    '<p>這個頁面尚未存到離線快取。請在有網路時開啟智慧記帳本一次，之後就能離線使用。</p>' +
    '<button onclick="location.reload()" style="padding:10px 16px;font-size:15px;">重新嘗試</button>' +
    '</body></html>';
  return new Response(html, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function networkFirstPage(event) {
  const req = event.request;
  const networkPromise = fetch(req).then(async (resp) => {
    if (resp && resp.ok && resp.type !== "opaqueredirect" && isHtmlResponse(resp)) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(stripQuery(req.url), await toCleanResponse(resp.clone()));
    }
    return resp;
  });
  // 即使先回應了快取版本，也讓背景下載完成並更新快取（下次開啟就是新版）
  event.waitUntil(networkPromise.catch(() => {}));

  try {
    const resp = await withTimeout(networkPromise, NETWORK_TIMEOUT_MS);
    if (resp.type === "opaqueredirect" || resp.ok) return resp;
    // 伺服器錯誤（例如 GitHub Pages 暫時故障）：有快取就用快取
    return (await findCachedPage(req)) || resp;
  } catch (e) {
    const cached = await findCachedPage(req);
    if (cached) return cached;
    try {
      return await networkPromise; // 沒有快取：只能繼續等網路
    } catch (err) {
      return offlineFallbackResponse();
    }
  }
}

async function staleWhileRevalidate(event) {
  const req = event.request;
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);
  const update = fetch(req).then(async (resp) => {
    if (resp && resp.ok) await cache.put(req, resp.clone());
    return resp;
  });
  event.waitUntil(update.catch(() => {}));
  if (cached) return cached;
  return update;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // 跨網域（GitHub API、Worker 報價、Yahoo 等）完全不攔截
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith("/sw.js")) return;

  if (req.mode === "navigate") {
    event.respondWith(networkFirstPage(event));
    return;
  }
  if (req.destination === "image" || /\.(png|ico|svg|webp)$/i.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(event));
  }
});
