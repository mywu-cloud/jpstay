/**
* jpstay-api — Cloudflare Worker proxy for Rakuten Travel API + Jalan Web Service
*
* Keeps API secrets on the server side instead of requiring users to paste
* them into the browser. Adds an edge cache so repeated identical searches do
* not re-hit the upstream APIs: area lists are cached for 1 day, but vacancy /
* price searches only for 2 minutes — rooms sell out and prices change, and a
* long cache made two searches seconds apart return inconsistent results.
*
* Routes:
*   GET /vacant-hotel-search   -> proxies Rakuten Travel/VacantHotelSearch/20170426 (JSON)
*   GET /area-class             -> proxies Rakuten Travel/GetAreaClass/20140210 (JSON)
*   GET /jalan-area-search      -> proxies Jalan APICommon/AreaSearch/V1 (XML)
*   GET /jalan-vacant-search    -> proxies Jalan APIAdvance/StockSearch/V1 (XML)
*
* NOTE: Rakuten migrated the Travel API to the openapi.rakuten.co.jp/engine/api
* domain (the legacy app.rakuten.co.jp/services/api domain no longer recognizes
* newly issued applicationId values, which caused a persistent "specify valid
* applicationId" error even with correct credentials).
*
* Required secrets (set via Cloudflare dashboard, Settings > Variables and Secrets):
*   RAKUTEN_APP_ID
*   RAKUTEN_ACCESS_KEY   (Rakuten Travel API now requires this in addition to applicationId)
*   JALAN_API_KEY
*
* Optional var (set in wrangler.toml):
*   ALLOWED_ORIGIN (defaults to https://jpstay.pages.dev)
*/

const RAKUTEN_ENDPOINTS = {
        "/vacant-hotel-search": "https://openapi.rakuten.co.jp/engine/api/Travel/VacantHotelSearch/20170426",
        "/area-class": "https://openapi.rakuten.co.jp/engine/api/Travel/GetAreaClass/20140210",
};

const JALAN_ENDPOINTS = {
        "/jalan-area-search": "http://jws.jalan.net/APICommon/AreaSearch/V1/",
        "/jalan-vacant-search": "http://jws.jalan.net/APIAdvance/StockSearch/V1/",
};

function corsHeaders(env) {
        const origin = env.ALLOWED_ORIGIN || "https://jpstay.pages.dev";
        return {
                  "Access-Control-Allow-Origin": origin,
                  "Access-Control-Allow-Methods": "GET, OPTIONS",
                  "Access-Control-Allow-Headers": "Content-Type",
                  "Vary": "Origin",
        };
}

function jsonError(error, message, status, headers) {
        return new Response(JSON.stringify({ error, message }), {
                  status,
                  headers: { "Content-Type": "application/json", ...headers },
        });
}

// 空房與價格變動快，只快取 2 分鐘；地區清單幾乎不變，快取 1 天
const CACHE_TTL = { "/area-class": 86400, "/jalan-area-search": 86400 };
const DEFAULT_TTL = 120;

async function cachedFetch(targetUrl, headers, ctx, contentType, ttl) {
        ttl = ttl || DEFAULT_TTL;
        const cache = caches.default;
        const cacheKey = new Request(targetUrl.toString(), { method: "GET" });
        let response = await cache.match(cacheKey);
        if (response) {
                  response = new Response(response.body, response);
                  for (const [k, v] of Object.entries(headers)) response.headers.set(k, v);
                  return response;
        }
        const apiResp = await fetch(targetUrl.toString());
        const body = await apiResp.text();
        response = new Response(body, {
                  status: apiResp.status,
                  headers: { "Content-Type": contentType, "Cache-Control": "public, max-age=" + ttl, ...headers },
        });
        if (apiResp.ok) ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
}

async function handleRakuten(pathname, url, env, headers, ctx) {
        if (!env.RAKUTEN_APP_ID) {
                  return jsonError("server_misconfigured", "RAKUTEN_APP_ID secret is not set.", 500, headers);
        }
        if (!env.RAKUTEN_ACCESS_KEY) {
                  return jsonError("server_misconfigured", "RAKUTEN_ACCESS_KEY secret is not set.", 500, headers);
        }
        const targetUrl = new URL(RAKUTEN_ENDPOINTS[pathname]);
        for (const [key, value] of url.searchParams.entries()) {
                  if (key === "applicationId" || key === "accessKey" || key === "format" || key === "callback") continue;
                  targetUrl.searchParams.set(key, value);
        }
        targetUrl.searchParams.set("format", "json");
        targetUrl.searchParams.set("applicationId", env.RAKUTEN_APP_ID);
        targetUrl.searchParams.set("accessKey", env.RAKUTEN_ACCESS_KEY);
        return cachedFetch(targetUrl, headers, ctx, "application/json", CACHE_TTL[pathname]);
}

async function handleJalan(pathname, url, env, headers, ctx) {
        if (!env.JALAN_API_KEY) {
                  return jsonError("server_misconfigured", "JALAN_API_KEY secret is not set.", 500, headers);
        }
        const targetUrl = new URL(JALAN_ENDPOINTS[pathname]);
        for (const [key, value] of url.searchParams.entries()) {
                  if (key === "key") continue;
                  targetUrl.searchParams.set(key, value);
        }
        targetUrl.searchParams.set("key", env.JALAN_API_KEY);
        return cachedFetch(targetUrl, headers, ctx, "text/xml; charset=UTF-8", CACHE_TTL[pathname]);
}

export default {
        async fetch(request, env, ctx) {
                  const headers = corsHeaders(env);
                  if (request.method === "OPTIONS") return new Response(null, { headers });

          const url = new URL(request.url);
                  const pathname = url.pathname;

          if (RAKUTEN_ENDPOINTS[pathname]) {
                      return handleRakuten(pathname, url, env, headers, ctx);
          }
                  if (JALAN_ENDPOINTS[pathname]) {
                              return handleJalan(pathname, url, env, headers, ctx);
                  }
                  return jsonError("not_found", "Unknown route.", 404, headers);
        },
};
