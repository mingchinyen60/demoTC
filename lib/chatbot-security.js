// Pure Web-Standard ES module (compatible with Cloudflare Pages Functions and Node.js 18+)
// Provides origin/CORS lockdown, request size caps, input sanitization, rate limiting,
// HMAC-SHA256 session tokens, and Cloudflare Turnstile verification.

export const PRODUCTION_ORIGINS = [
  "https://timecubic.com",
  "https://www.timecubic.com"
];

export const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const MAX_CHAT_BODY_BYTES = 24 * 1024;
export const MAX_TRANSCRIPT_BODY_BYTES = 48 * 1024;
export const MAX_SESSION_BODY_BYTES = 4 * 1024;

const PAGE_PATH_REGEX = /^\/[a-zA-Z0-9/_.-]{0,80}$/;
const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{4,40}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// In-isolate fallback rate-limit store (used when CHAT_RATE_LIMIT_KV is not bound).
const memoryRateStore = new Map();

export function resetRateLimitStore() {
  memoryRateStore.clear();
}

export function isLocalhostUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

export function getClientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp && cfIp.trim()) return cfIp.trim().slice(0, 64);
  const xff = request.headers.get("X-Forwarded-For");
  if (xff && xff.trim()) {
    const first = xff.split(",")[0].trim();
    if (first) return first.slice(0, 64);
  }
  return "local";
}

function getAllowedOriginsSet(request, env = {}) {
  const allowed = new Set(PRODUCTION_ORIGINS);
  try {
    const reqUrl = new URL(request.url);
    allowed.add(reqUrl.origin);
  } catch {
    // Ignore malformed request URL
  }
  if (typeof env?.ALLOWED_ORIGINS === "string" && env.ALLOWED_ORIGINS.trim()) {
    for (const rawEntry of env.ALLOWED_ORIGINS.split(",")) {
      const entry = rawEntry.trim();
      if (!entry) continue;
      try {
        const parsed = new URL(entry);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          allowed.add(parsed.origin);
        }
      } catch {
        // Ignore invalid origin entry
      }
    }
  }
  return allowed;
}

export function evaluateOrigin(request, env = {}) {
  const allowedOrigins = getAllowedOriginsSet(request, env);
  const originHeader = request.headers.get("Origin");

  if (originHeader && originHeader.trim()) {
    const trimmedOrigin = originHeader.trim();
    if (allowedOrigins.has(trimmedOrigin)) {
      return { allowed: true, corsOrigin: trimmedOrigin };
    }
    return { allowed: false, corsOrigin: null, reason: "origin_not_allowed" };
  }

  if (isLocalhostUrl(request.url)) {
    return { allowed: true, corsOrigin: null };
  }

  const refererHeader = request.headers.get("Referer");
  if (refererHeader && refererHeader.trim()) {
    try {
      const refererOrigin = new URL(refererHeader.trim()).origin;
      if (allowedOrigins.has(refererOrigin)) {
        return { allowed: true, corsOrigin: refererOrigin };
      }
    } catch {
      // Ignore invalid Referer
    }
  }

  return { allowed: false, corsOrigin: null, reason: "missing_origin" };
}

export function buildSecurityHeaders(corsOrigin, extraHeaders = {}) {
  const headers = {
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Vary": "Origin",
    ...extraHeaders
  };
  if (corsOrigin) {
    headers["Access-Control-Allow-Origin"] = corsOrigin;
  }
  return headers;
}

export function buildPreflightResponse(request, env = {}, allowedMethods = "POST, OPTIONS") {
  const originHeader = request.headers.get("Origin");
  const { allowed, corsOrigin } = evaluateOrigin(request, env);

  if (originHeader && !allowed) {
    return new Response(null, {
      status: 403,
      headers: {
        "Vary": "Origin",
        "X-Content-Type-Options": "nosniff"
      }
    });
  }

  const headers = {
    "Access-Control-Allow-Methods": allowedMethods,
    "Access-Control-Allow-Headers": "Content-Type, X-TC-Chat-Session",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin"
  };
  if (corsOrigin) {
    headers["Access-Control-Allow-Origin"] = corsOrigin;
  }
  return new Response(null, { status: 204, headers });
}

export function jsonResponse(payload, status = 200, corsOrigin = null, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: buildSecurityHeaders(corsOrigin, extraHeaders)
  });
}

export async function readJsonBodyWithLimit(request, maxBytes) {
  const contentLengthRaw = request.headers.get("Content-Length");
  if (contentLengthRaw !== null) {
    const contentLength = Number(contentLengthRaw);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { ok: false, status: 413, error: "Request payload is too large." };
    }
  }

  let rawText;
  try {
    rawText = await request.text();
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON request body." };
  }

  if (textEncoder.encode(rawText).byteLength > maxBytes) {
    return { ok: false, status: 413, error: "Request payload is too large." };
  }

  try {
    const data = JSON.parse(rawText);
    return { ok: true, data };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON request body." };
  }
}

export function sanitizePagePath(rawPage) {
  if (typeof rawPage !== "string") return "/";
  const stripped = rawPage.split(/[?#]/)[0].trim();
  if (!stripped) return "/";
  const withLeadingSlash = stripped.startsWith("/") ? stripped : `/${stripped}`;
  if (withLeadingSlash.includes("..")) return "/";
  if (!PAGE_PATH_REGEX.test(withLeadingSlash)) return "/";
  return withLeadingSlash;
}

export function sanitizeSessionId(rawId) {
  if (typeof rawId !== "string") return "";
  const trimmed = rawId.trim();
  if (!SESSION_ID_REGEX.test(trimmed)) return "";
  return trimmed;
}

export function getSessionSigningSecret(env = {}) {
  return env?.CHAT_SESSION_SECRET || env?.GEMINI_API_KEY || env?.RESEND_API_KEY || "";
}

export function isTurnstileConfigured(env = {}) {
  return Boolean(env?.TURNSTILE_SITE_KEY && env?.TURNSTILE_SECRET_KEY);
}

export function isSessionRequired(request, env = {}) {
  if (isTurnstileConfigured(env)) return true;
  if (Boolean(env?.CHAT_SESSION_SECRET)) return true;
  if (!isLocalhostUrl(request.url) && env?.REQUIRE_CHAT_SESSION !== "false") return true;
  return false;
}

function toBase64Url(uint8Array) {
  let binary = "";
  for (let i = 0; i < uint8Array.length; i++) {
    binary += String.fromCharCode(uint8Array[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str) {
  if (typeof str !== "string" || !str) return null;
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function importHmacKey(secret) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(`tc-chat-hmac-v1:${secret}`));
  return crypto.subtle.importKey(
    "raw",
    digest,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function hashClientIp(clientIp, secret) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(`tc-ip-v1:${secret}:${clientIp || "local"}`)
  );
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export async function createSessionToken(
  { sessionId, clientIp, turnstileVerified = false },
  env = {},
  now = Date.now()
) {
  const secret = getSessionSigningSecret(env);
  if (!secret) {
    throw new Error("Session signing secret is not configured.");
  }
  const safeSid = sanitizeSessionId(sessionId);
  if (!safeSid) {
    throw new Error("Valid sessionId is required to create a session token.");
  }

  const payload = {
    sid: safeSid,
    iph: await hashClientIp(clientIp, secret),
    iat: now,
    exp: now + SESSION_TTL_MS,
    ts: Boolean(turnstileVerified)
  };
  const payloadB64 = toBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, textEncoder.encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sigBuf));
  return `${payloadB64}.${sigB64}`;
}

export async function verifySessionToken(
  token,
  { clientIp, sessionId = "", requireTurnstile = false },
  env = {},
  now = Date.now()
) {
  if (typeof token !== "string" || !token.includes(".")) {
    return { valid: false, reason: "missing_or_malformed_token" };
  }
  const secret = getSessionSigningSecret(env);
  if (!secret) {
    return { valid: false, reason: "missing_signing_secret" };
  }

  const parts = token.trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: "malformed_token" };
  }
  const [payloadB64, sigB64] = parts;
  const sigBytes = fromBase64Url(sigB64);
  if (!sigBytes) {
    return { valid: false, reason: "invalid_signature_encoding" };
  }

  let isSigValid = false;
  try {
    const key = await importHmacKey(secret);
    isSigValid = await crypto.subtle.verify("HMAC", key, sigBytes, textEncoder.encode(payloadB64));
  } catch {
    isSigValid = false;
  }
  if (!isSigValid) {
    return { valid: false, reason: "invalid_signature" };
  }

  const payloadBytes = fromBase64Url(payloadB64);
  if (!payloadBytes) {
    return { valid: false, reason: "invalid_payload_encoding" };
  }

  let payload;
  try {
    payload = JSON.parse(textDecoder.decode(payloadBytes));
  } catch {
    return { valid: false, reason: "invalid_payload_json" };
  }

  if (!payload || typeof payload.exp !== "number" || payload.exp <= now) {
    return { valid: false, reason: "token_expired" };
  }

  const expectedIpHash = await hashClientIp(clientIp, secret);
  if (payload.iph !== expectedIpHash) {
    return { valid: false, reason: "ip_mismatch" };
  }

  if (sessionId && payload.sid !== sessionId) {
    return { valid: false, reason: "session_id_mismatch" };
  }

  if (requireTurnstile && payload.ts !== true) {
    return { valid: false, reason: "turnstile_required" };
  }

  return { valid: true, payload };
}

export async function verifyTurnstileToken(turnstileToken, clientIp, env = {}) {
  if (typeof turnstileToken !== "string" || !turnstileToken.trim()) {
    return { success: false, errorCodes: ["missing-input-response"] };
  }

  const form = new URLSearchParams();
  form.set("secret", env.TURNSTILE_SECRET_KEY);
  form.set("response", turnstileToken.trim());
  if (clientIp && clientIp !== "local") {
    form.set("remoteip", clientIp);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: controller.signal
    });
    const json = await res.json().catch(() => null);
    return {
      success: Boolean(res.ok && json && json.success),
      errorCodes: Array.isArray(json?.["error-codes"]) ? json["error-codes"] : []
    };
  } catch {
    return { success: false, errorCodes: ["siteverify-network-error"] };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function checkRateLimit({
  namespace,
  key,
  limit,
  windowMs,
  env = {},
  now = Date.now()
}) {
  if (env?.DISABLE_RATE_LIMIT === "true") {
    return { allowed: true, remaining: limit, retryAfterSec: 0 };
  }

  const kv = env?.CHAT_RATE_LIMIT_KV;
  if (kv && typeof kv.get === "function" && typeof kv.put === "function") {
    const bucket = Math.floor(now / windowMs);
    const kvKey = `rl:${namespace}:${key}:${bucket}`;
    const rawCount = await kv.get(kvKey);
    const count = rawCount ? Number(rawCount) || 0 : 0;
    const windowEnd = (bucket + 1) * windowMs;
    const retryAfterSec = Math.max(1, Math.ceil((windowEnd - now) / 1000));
    if (count >= limit) {
      return { allowed: false, remaining: 0, retryAfterSec };
    }
    const nextCount = count + 1;
    const expirationTtl = Math.max(60, Math.ceil(windowMs / 1000) + 10);
    await kv.put(kvKey, String(nextCount), { expirationTtl });
    return { allowed: true, remaining: Math.max(0, limit - nextCount), retryAfterSec };
  }

  if (memoryRateStore.size > 1000) {
    for (const [entryKey, entryVal] of memoryRateStore.entries()) {
      if (entryVal.resetAt <= now) {
        memoryRateStore.delete(entryKey);
      }
    }
  }

  const memKey = `${namespace}:${key}`;
  let entry = memoryRateStore.get(memKey);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
  }

  const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  if (entry.count >= limit) {
    memoryRateStore.set(memKey, entry);
    return { allowed: false, remaining: 0, retryAfterSec };
  }

  entry.count += 1;
  memoryRateStore.set(memKey, entry);
  return { allowed: true, remaining: Math.max(0, limit - entry.count), retryAfterSec };
}
