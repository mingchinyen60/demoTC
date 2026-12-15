// Cloudflare Pages Function: /api/chat-session
// Issues short-lived HMAC-signed chat session tokens and verifies Cloudflare Turnstile when configured.

import {
  MAX_SESSION_BODY_BYTES,
  SESSION_TTL_MS,
  buildPreflightResponse,
  checkRateLimit,
  createSessionToken,
  evaluateOrigin,
  getClientIp,
  getSessionSigningSecret,
  isSessionRequired,
  isTurnstileConfigured,
  jsonResponse,
  readJsonBodyWithLimit,
  sanitizeSessionId,
  verifyTurnstileToken
} from "../../lib/chatbot-security.js";

export async function onRequestOptions(context) {
  return buildPreflightResponse(context.request, context.env, "GET, POST, OPTIONS");
}

export async function onRequestGet(context) {
  const env = context.env || {};
  const originCheck = evaluateOrigin(context.request, env);
  if (!originCheck.allowed) {
    return jsonResponse({ success: false, error: "Origin not allowed." }, 403, originCheck.corsOrigin);
  }

  const turnstileEnabled = isTurnstileConfigured(env);
  const sessionRequired = isSessionRequired(context.request, env);
  return jsonResponse(
    {
      success: true,
      turnstileEnabled,
      turnstileSiteKey: turnstileEnabled ? env.TURNSTILE_SITE_KEY : null,
      sessionRequired
    },
    200,
    originCheck.corsOrigin
  );
}

export async function onRequestPost(context) {
  const env = context.env || {};
  const originCheck = evaluateOrigin(context.request, env);
  if (!originCheck.allowed) {
    return jsonResponse({ success: false, error: "Origin not allowed." }, 403, originCheck.corsOrigin);
  }

  try {
    const clientIp = getClientIp(context.request);
    const rate = await checkRateLimit({
      namespace: "chat-session",
      key: clientIp,
      limit: 10,
      windowMs: 10 * 60 * 1000,
      env
    });
    if (!rate.allowed) {
      return jsonResponse(
        {
          success: false,
          error: "Too many chat session requests. Please wait a moment and try again."
        },
        429,
        originCheck.corsOrigin,
        { "Retry-After": String(rate.retryAfterSec) }
      );
    }

    const bodyResult = await readJsonBodyWithLimit(context.request, MAX_SESSION_BODY_BYTES);
    if (!bodyResult.ok) {
      return jsonResponse({ success: false, error: bodyResult.error }, bodyResult.status, originCheck.corsOrigin);
    }

    const data = bodyResult.data || {};
    if (data.website_hp && String(data.website_hp).trim().length > 0) {
      return jsonResponse({ success: false, error: "Request rejected." }, 403, originCheck.corsOrigin);
    }

    let sessionId;
    if (typeof data.sessionId === "string" && data.sessionId.trim().length > 0) {
      sessionId = sanitizeSessionId(data.sessionId);
      if (!sessionId) {
        return jsonResponse({ success: false, error: "Invalid sessionId format." }, 400, originCheck.corsOrigin);
      }
    } else {
      sessionId = "TC-CHAT-" + Math.random().toString(36).substring(2, 8).toUpperCase();
    }

    if (!getSessionSigningSecret(env)) {
      return jsonResponse(
        { success: false, error: "Chat session service is not configured on the server." },
        503,
        originCheck.corsOrigin
      );
    }

    const turnstileEnabled = isTurnstileConfigured(env);
    if (turnstileEnabled) {
      const verification = await verifyTurnstileToken(data.turnstileToken, clientIp, env);
      if (!verification.success) {
        return jsonResponse(
          {
            success: false,
            code: "TURNSTILE_FAILED",
            error: "Security verification failed. Please try again."
          },
          403,
          originCheck.corsOrigin
        );
      }
    }

    const sessionToken = await createSessionToken(
      {
        sessionId,
        clientIp,
        turnstileVerified: turnstileEnabled
      },
      env
    );

    return jsonResponse(
      {
        success: true,
        sessionId,
        sessionToken,
        expiresInSec: Math.floor(SESSION_TTL_MS / 1000),
        turnstileVerified: turnstileEnabled
      },
      200,
      originCheck.corsOrigin
    );
  } catch (err) {
    console.error("[Chat Session] Unexpected error:", err);
    return jsonResponse({ success: false, error: "Internal server error" }, 500, originCheck.corsOrigin);
  }
}
