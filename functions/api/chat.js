// Cloudflare Pages Function: /api/chat
// Proxies TimeCubic website Q&A to Google Gemini API while keeping GEMINI_API_KEY server-side
// and enforcing origin checks, rate limits, payload caps, and signed chat sessions.

import { analyzeConversation, buildSystemInstruction } from "../../lib/chatbot-knowledge.js";
import {
  MAX_CHAT_BODY_BYTES,
  buildPreflightResponse,
  checkRateLimit,
  evaluateOrigin,
  getClientIp,
  isSessionRequired,
  isTurnstileConfigured,
  jsonResponse,
  readJsonBodyWithLimit,
  sanitizePagePath,
  sanitizeSessionId,
  verifySessionToken
} from "../../lib/chatbot-security.js";

const MAX_USER_TURNS = 15;
const MAX_MESSAGE_CHARS = 1000;
const MAX_HISTORY_MESSAGES = 12;
const MAX_OUTPUT_TOKENS = 1024;
const UPSTREAM_TIMEOUT_MS = 25000;

export async function onRequestOptions(context) {
  return buildPreflightResponse(context.request, context.env, "POST, OPTIONS");
}

export async function onRequestPost(context) {
  const env = context.env || {};
  const originCheck = evaluateOrigin(context.request, env);
  if (!originCheck.allowed) {
    return jsonResponse({ success: false, error: "Origin not allowed." }, 403, originCheck.corsOrigin);
  }

  try {
    const clientIp = getClientIp(context.request);

    // 1. Per-IP burst and sustained rate limits
    const burst = await checkRateLimit({
      namespace: "chat-burst",
      key: clientIp,
      limit: 6,
      windowMs: 60 * 1000,
      env
    });
    if (!burst.allowed) {
      return jsonResponse(
        {
          success: false,
          error: "Too many messages sent too quickly. Please wait a moment and try again."
        },
        429,
        originCheck.corsOrigin,
        { "Retry-After": String(burst.retryAfterSec) }
      );
    }

    const sustained = await checkRateLimit({
      namespace: "chat-sustained",
      key: clientIp,
      limit: 25,
      windowMs: 10 * 60 * 1000,
      env
    });
    if (!sustained.allowed) {
      return jsonResponse(
        {
          success: false,
          error: "Chat rate limit reached. Please wait a few minutes or email info@timecubic.com."
        },
        429,
        originCheck.corsOrigin,
        { "Retry-After": String(sustained.retryAfterSec) }
      );
    }

    // 2. Bounded JSON body read
    const bodyResult = await readJsonBodyWithLimit(context.request, MAX_CHAT_BODY_BYTES);
    if (!bodyResult.ok) {
      return jsonResponse({ success: false, error: bodyResult.error }, bodyResult.status, originCheck.corsOrigin);
    }

    const data = bodyResult.data || {};
    const { messages, page, leadCaptured, leadDismissed, website_hp } = data;

    // 3. Spam honeypot check
    if (website_hp && String(website_hp).trim().length > 0) {
      return jsonResponse(
        {
          success: true,
          reply: "Thank you for reaching out to TimeCubic. Please visit contact.html or email info@timecubic.com for engineering assistance.",
          analysis: analyzeConversation([], { leadCaptured: true, leadDismissed: true }),
          modelUsed: "filtered"
        },
        200,
        originCheck.corsOrigin
      );
    }

    // 4. Signed session token verification (always required in prod/preview or when Turnstile/secret configured)
    const token =
      context.request.headers.get("X-TC-Chat-Session") ||
      (typeof data.sessionToken === "string" ? data.sessionToken : "");
    const sessionId = sanitizeSessionId(data.sessionId);

    if (isSessionRequired(context.request, env) || token) {
      const verification = await verifySessionToken(
        token,
        {
          clientIp,
          sessionId,
          requireTurnstile: isTurnstileConfigured(env)
        },
        env
      );
      if (!verification.valid) {
        return jsonResponse(
          {
            success: false,
            code: "SESSION_INVALID",
            error: "Your chat session expired or could not be verified. Refreshing session..."
          },
          403,
          originCheck.corsOrigin
        );
      }
    }

    // 5. Validate and sanitize messages
    if (!Array.isArray(messages) || messages.length === 0) {
      return jsonResponse(
        {
          success: false,
          error: "Messages array is required and cannot be empty."
        },
        400,
        originCheck.corsOrigin
      );
    }

    const sanitizedMessages = messages
      .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .map((m) => ({
        role: m.role,
        content: m.content.trim().slice(0, MAX_MESSAGE_CHARS)
      }))
      .filter((m) => m.content.length > 0);

    const userTurns = sanitizedMessages.filter((m) => m.role === "user");
    if (userTurns.length === 0) {
      return jsonResponse(
        {
          success: false,
          error: "At least one non-empty user message is required."
        },
        400,
        originCheck.corsOrigin
      );
    }

    if (userTurns.length > MAX_USER_TURNS) {
      return jsonResponse(
        {
          success: false,
          error: "Session message limit reached. Please start a new chat or contact TimeCubic engineering at info@timecubic.com."
        },
        429,
        originCheck.corsOrigin
      );
    }

    // 6. Analyze keywords, products, and lead-capture timing
    const analysis = analyzeConversation(sanitizedMessages, { leadCaptured, leadDismissed });

    // 7. Read server-side Gemini credentials & optional AI Gateway base URL
    const geminiApiKey = env.GEMINI_API_KEY;
    const model = env.GEMINI_MODEL || "gemini-2.5-flash";

    if (!geminiApiKey) {
      return jsonResponse(
        {
          success: false,
          error: "GEMINI_API_KEY is not configured on the server."
        },
        503,
        originCheck.corsOrigin
      );
    }

    // 8. Build Gemini payload (bounded history + sanitized page + grounded system instruction)
    const recentMessages = sanitizedMessages.slice(-MAX_HISTORY_MESSAGES);
    const systemInstructionText = buildSystemInstruction({
      currentPage: sanitizePagePath(page),
      shouldPromptLead: analysis.shouldPromptLead,
      promptReason: analysis.promptReason
    });

    const contents = recentMessages.map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }]
    }));

    const baseUrl = (env.GEMINI_API_BASE_URL || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
    const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    const upstreamHeaders = {
      "Content-Type": "application/json",
      "x-goog-api-key": geminiApiKey
    };
    if (env.CF_AIG_TOKEN) {
      upstreamHeaders["cf-aig-authorization"] = `Bearer ${env.CF_AIG_TOKEN}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    let geminiRes;
    try {
      geminiRes = await fetch(endpoint, {
        method: "POST",
        headers: upstreamHeaders,
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemInstructionText }]
          },
          contents,
          generationConfig: {
            temperature: 0.3,
            maxOutputTokens: MAX_OUTPUT_TOKENS
          }
        })
      });
    } catch (fetchErr) {
      if (fetchErr?.name === "AbortError") {
        return jsonResponse(
          {
            success: false,
            error: "Our AI assistant took too long to respond. Please try again or email info@timecubic.com."
          },
          504,
          originCheck.corsOrigin
        );
      }
      throw fetchErr;
    } finally {
      clearTimeout(timeoutId);
    }

    let geminiData = null;
    try {
      geminiData = await geminiRes.json();
    } catch {
      geminiData = null;
    }

    if (!geminiRes.ok) {
      const apiMsg = geminiData?.error?.message || `Gemini API returned HTTP ${geminiRes.status}`;
      if (geminiRes.status === 429) {
        return jsonResponse(
          {
            success: false,
            error: "Our AI assistant is temporarily busy (rate limit). Please try again in a few seconds or email info@timecubic.com."
          },
          429,
          originCheck.corsOrigin
        );
      }
      if (geminiRes.status === 401 || geminiRes.status === 403) {
        return jsonResponse(
          {
            success: false,
            error: "Gemini API key was rejected by Google AI. Please verify GEMINI_API_KEY in server settings."
          },
          502,
          originCheck.corsOrigin
        );
      }
      return jsonResponse(
        {
          success: false,
          error: `AI service error: ${apiMsg}`
        },
        502,
        originCheck.corsOrigin
      );
    }

    const parts = geminiData?.candidates?.[0]?.content?.parts;
    const reply = Array.isArray(parts)
      ? parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("").trim()
      : "";

    if (!reply) {
      return jsonResponse(
        {
          success: false,
          error: "The AI model returned an empty response. Please rephrase your question or contact info@timecubic.com."
        },
        502,
        originCheck.corsOrigin
      );
    }

    return jsonResponse(
      {
        success: true,
        reply,
        analysis,
        modelUsed: model
      },
      200,
      originCheck.corsOrigin
    );
  } catch (err) {
    console.error("[Chat API] Unexpected error:", err);
    return jsonResponse(
      {
        success: false,
        error: "Internal server error"
      },
      500,
      originCheck.corsOrigin
    );
  }
}
