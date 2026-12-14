// Cloudflare Pages Function: /api/chat
// Proxies TimeCubic website Q&A to Google Gemini API while keeping GEMINI_API_KEY server-side.

import { analyzeConversation, buildSystemInstruction } from "../../lib/chatbot-knowledge.js";

const MAX_USER_TURNS = 20;
const MAX_MESSAGE_CHARS = 1500;
const MAX_HISTORY_MESSAGES = 20;

const CORS_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*"
};

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });
}

export async function onRequestPost(context) {
  try {
    let data;
    try {
      data = await context.request.json();
    } catch {
      return jsonResponse({ success: false, error: "Invalid JSON request body." }, 400);
    }

    const { messages, page, leadCaptured, leadDismissed, website_hp } = data || {};

    // 1. Spam honeypot check
    if (website_hp && String(website_hp).trim().length > 0) {
      return jsonResponse({
        success: true,
        reply: "Thank you for reaching out to TimeCubic. Please visit contact.html or email info@timecubic.com for engineering assistance.",
        analysis: analyzeConversation([], { leadCaptured: true, leadDismissed: true }),
        modelUsed: "filtered"
      }, 200);
    }

    // 2. Validate and sanitize messages
    if (!Array.isArray(messages) || messages.length === 0) {
      return jsonResponse({
        success: false,
        error: "Messages array is required and cannot be empty."
      }, 400);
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
      return jsonResponse({
        success: false,
        error: "At least one non-empty user message is required."
      }, 400);
    }

    if (userTurns.length > MAX_USER_TURNS) {
      return jsonResponse({
        success: false,
        error: "Session message limit reached. Please start a new chat or contact TimeCubic engineering at info@timecubic.com."
      }, 429);
    }

    // 3. Analyze keywords, products, and lead-capture timing
    const analysis = analyzeConversation(sanitizedMessages, { leadCaptured, leadDismissed });

    // 4. Read server-side Gemini credentials
    const env = context.env || {};
    const geminiApiKey = env.GEMINI_API_KEY;
    const model = env.GEMINI_MODEL || "gemini-2.5-flash";

    if (!geminiApiKey) {
      return jsonResponse({
        success: false,
        error: "GEMINI_API_KEY is not configured on the server."
      }, 503);
    }

    // 5. Build Gemini payload (bounded history + grounded system instruction)
    const recentMessages = sanitizedMessages.slice(-MAX_HISTORY_MESSAGES);
    const systemInstructionText = buildSystemInstruction({
      currentPage: typeof page === "string" && page.trim() ? page.trim().slice(0, 120) : "/",
      shouldPromptLead: analysis.shouldPromptLead,
      promptReason: analysis.promptReason
    });

    const contents = recentMessages.map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }]
    }));

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    const geminiRes = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": geminiApiKey
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemInstructionText }]
        },
        contents,
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: 2048
        }
      })
    });

    let geminiData = null;
    try {
      geminiData = await geminiRes.json();
    } catch {
      geminiData = null;
    }

    if (!geminiRes.ok) {
      const apiMsg = geminiData?.error?.message || `Gemini API returned HTTP ${geminiRes.status}`;
      if (geminiRes.status === 429) {
        return jsonResponse({
          success: false,
          error: "Our AI assistant is temporarily busy (rate limit). Please try again in a few seconds or email info@timecubic.com."
        }, 429);
      }
      if (geminiRes.status === 401 || geminiRes.status === 403) {
        return jsonResponse({
          success: false,
          error: "Gemini API key was rejected by Google AI. Please verify GEMINI_API_KEY in server settings."
        }, 502);
      }
      return jsonResponse({
        success: false,
        error: `AI service error: ${apiMsg}`
      }, 502);
    }

    const parts = geminiData?.candidates?.[0]?.content?.parts;
    const reply = Array.isArray(parts)
      ? parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("").trim()
      : "";

    if (!reply) {
      return jsonResponse({
        success: false,
        error: "The AI model returned an empty response. Please rephrase your question or contact info@timecubic.com."
      }, 502);
    }

    return jsonResponse({
      success: true,
      reply,
      analysis,
      modelUsed: model
    }, 200);
  } catch (err) {
    return jsonResponse({
      success: false,
      error: err?.message || "Internal server error"
    }, 500);
  }
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: CORS_HEADERS
  });
}
