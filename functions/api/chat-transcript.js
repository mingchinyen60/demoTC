// Cloudflare Pages Function: /api/chat-transcript
// Analyzes chatbot conversation keywords and emails consolidated transcripts via Resend
// with origin checks, rate limits, payload caps, and signed session verification.

import {
  analyzeConversation,
  renderEmailMarkdown,
  renderPlainTextMarkdown
} from "../../lib/chatbot-knowledge.js";
import {
  MAX_TRANSCRIPT_BODY_BYTES,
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

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_TRANSCRIPT_MESSAGES = 40;
const MAX_TRANSCRIPT_MSG_CHARS = 2000;
const ALLOWED_TRIGGERS = new Set(["lead_submitted", "send_to_engineering", "chat_idle", "session_close"]);
const RESEND_TIMEOUT_MS = 15000;

export async function onRequestOptions(context) {
  return buildPreflightResponse(context.request, context.env, "POST, OPTIONS");
}

export async function onRequestPost(context) {
  const env = context.env || {};
  const originCheck = evaluateOrigin(context.request, env);
  if (!originCheck.allowed) {
    return jsonResponse({ success: false, emailSent: false, error: "Origin not allowed." }, 403, originCheck.corsOrigin);
  }

  try {
    // 1. Bounded JSON body read
    const bodyResult = await readJsonBodyWithLimit(context.request, MAX_TRANSCRIPT_BODY_BYTES);
    if (!bodyResult.ok) {
      return jsonResponse(
        { success: false, emailSent: false, error: bodyResult.error },
        bodyResult.status,
        originCheck.corsOrigin
      );
    }

    const data = bodyResult.data || {};
    const { sessionId, trigger: rawTrigger = "session_close", page = "/", messages, lead, website_hp } = data;
    const trigger = ALLOWED_TRIGGERS.has(rawTrigger) ? rawTrigger : "session_close";

    // 2. Spam honeypot filtering
    if (website_hp && String(website_hp).trim().length > 0) {
      return jsonResponse(
        {
          success: true,
          emailSent: false,
          skipped: "honeypot"
        },
        200,
        originCheck.corsOrigin
      );
    }

    // 3. Signed session token verification
    const clientIp = getClientIp(context.request);
    const sanitizedSid = sanitizeSessionId(sessionId);
    const token =
      context.request.headers.get("X-TC-Chat-Session") ||
      (typeof data.sessionToken === "string" ? data.sessionToken : "");

    if (isSessionRequired(context.request, env) || token) {
      const verification = await verifySessionToken(
        token,
        {
          clientIp,
          sessionId: sanitizedSid,
          requireTurnstile: isTurnstileConfigured(env)
        },
        env
      );
      if (!verification.valid) {
        return jsonResponse(
          {
            success: false,
            emailSent: false,
            code: "SESSION_INVALID",
            error: "Chat session could not be verified. Please refresh and try again."
          },
          403,
          originCheck.corsOrigin
        );
      }
    }

    // 4. Validate messages array (bounded to last MAX_TRANSCRIPT_MESSAGES)
    if (!Array.isArray(messages)) {
      return jsonResponse(
        {
          success: false,
          emailSent: false,
          error: "Messages array is required."
        },
        400,
        originCheck.corsOrigin
      );
    }

    const sanitizedMessages = messages
      .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .slice(-MAX_TRANSCRIPT_MESSAGES)
      .map((m) => ({
        role: m.role,
        content: m.content.trim().slice(0, MAX_TRANSCRIPT_MSG_CHARS),
        timestamp: typeof m.timestamp === "string" ? m.timestamp : null
      }))
      .filter((m) => m.content.length > 0);

    const analysis = analyzeConversation(sanitizedMessages);

    const safeLead = {
      name: lead && typeof lead.name === "string" ? lead.name.trim().slice(0, 120) : "",
      email: lead && typeof lead.email === "string" ? lead.email.trim().slice(0, 160) : "",
      organization: lead && typeof lead.organization === "string" ? lead.organization.trim().slice(0, 160) : "",
      notes: lead && typeof lead.notes === "string" ? lead.notes.trim().slice(0, 1000) : ""
    };

    const hasValidLeadEmail = Boolean(safeLead.email && EMAIL_REGEX.test(safeLead.email));

    if (trigger === "lead_submitted" && !hasValidLeadEmail) {
      return jsonResponse(
        {
          success: false,
          emailSent: false,
          error: "Please provide a valid work email address."
        },
        400,
        originCheck.corsOrigin
      );
    }

    // Skip noisy single-message anonymous bounces on tab close
    if (trigger === "session_close" && !hasValidLeadEmail && analysis.userTurnCount < 2) {
      return jsonResponse(
        {
          success: true,
          emailSent: false,
          skipped: "below_min_turns"
        },
        200,
        originCheck.corsOrigin
      );
    }

    // Require at least one message if no lead info was submitted
    if (sanitizedMessages.length === 0 && !hasValidLeadEmail) {
      return jsonResponse(
        {
          success: false,
          emailSent: false,
          error: "Cannot send an empty chat transcript."
        },
        400,
        originCheck.corsOrigin
      );
    }

    const safeSessionId = sanitizedSid || "TC-CHAT-" + Math.random().toString(36).substring(2, 8).toUpperCase();

    // 5. Rate limit email dispatch per IP and per sessionId (only after passing skip checks)
    const ipRate = await checkRateLimit({
      namespace: "transcript-ip",
      key: clientIp,
      limit: 4,
      windowMs: 10 * 60 * 1000,
      env
    });
    if (!ipRate.allowed) {
      return jsonResponse(
        {
          success: false,
          emailSent: false,
          error: "Too many transcript requests. Please wait a few minutes or email info@timecubic.com directly."
        },
        429,
        originCheck.corsOrigin,
        { "Retry-After": String(ipRate.retryAfterSec) }
      );
    }

    const sidRate = await checkRateLimit({
      namespace: "transcript-sid",
      key: safeSessionId,
      limit: 2,
      windowMs: 10 * 60 * 1000,
      env
    });
    if (!sidRate.allowed) {
      return jsonResponse(
        {
          success: false,
          emailSent: false,
          error: "Transcript limit reached for this chat session. Please email info@timecubic.com if you need additional follow-up."
        },
        429,
        originCheck.corsOrigin,
        { "Retry-After": String(sidRate.retryAfterSec) }
      );
    }

    // 6. Read environment variables securely
    const resendApiKey = env.RESEND_API_KEY;
    const recipientEmail = env.CHAT_NOTIFICATION_EMAIL || env.NOTIFICATION_EMAIL || "info@timecubic.com";
    const recipientMode = env.CHAT_NOTIFICATION_EMAIL ? "test_override" : "default";
    const configuredFrom = env.RESEND_FROM || "TimeCubic RFQ Gateway <onboarding@resend.dev>";

    if (!resendApiKey) {
      return jsonResponse(
        {
          success: false,
          emailSent: false,
          error: "RESEND_API_KEY is not configured on the server."
        },
        503,
        originCheck.corsOrigin
      );
    }

    // 7. Compose Subject & Email Body
    const safePage = sanitizePagePath(page);
    const timestamp = new Date().toISOString();

    const summaryParts = [...analysis.matchedProducts, ...analysis.matchedTopics].slice(0, 3);
    const topicSummary = summaryParts.length > 0 ? summaryParts.join(", ") : "Website Q&A";

    const subject = hasValidLeadEmail
      ? `[Chat Lead | ${analysis.leadScore}] ${safeLead.organization || safeLead.name || safeLead.email} — ${topicSummary}`
      : `[Chat Transcript | ${analysis.leadScore}] ${topicSummary} (${safeSessionId})`;

    const triggerLabelMap = {
      lead_submitted: "Visitor Submitted Contact Info",
      send_to_engineering: "Visitor Clicked Send to Engineering",
      chat_idle: "Visitor Finished Chatting (Inactivity Auto-Send)",
      session_close: "Session Closed / Tab Hidden"
    };
    const triggerLabel = triggerLabelMap[trigger] || "Chat Transcript";

    const priorityColor = analysis.leadScore === "High"
      ? { bg: "#fef2f2", text: "#b91c1c", border: "#fecaca" }
      : analysis.leadScore === "Medium"
        ? { bg: "#eff6ff", text: "#1d4ed8", border: "#bfdbfe" }
        : { bg: "#f8fafc", text: "#475569", border: "#cbd5e1" };

    const transcriptHtml = sanitizedMessages.map((msg) => {
      const isUser = msg.role === "user";
      const roleLabel = isUser ? (safeLead.name || "Visitor") : "TimeCubic AI";
      const boxBg = isUser ? "#eff6ff" : "#f8fafc";
      const borderCol = isUser ? "#2563eb" : "#94a3b8";
      const labelColor = isUser ? "#1d4ed8" : "#0f172a";
      const bodyHtml = isUser
        ? `<div style="font-size: 13px; line-height: 1.55; color: #1e293b; white-space: pre-wrap;">${escapeHtml(msg.content)}</div>`
        : `<div style="font-size: 13px; line-height: 1.55; color: #1e293b;">${renderEmailMarkdown(msg.content)}</div>`;
      return `
        <div style="margin-bottom: 12px; padding: 12px 14px; background-color: ${boxBg}; border-left: 4px solid ${borderCol}; border-radius: 6px;">
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: ${labelColor}; margin-bottom: 4px;">
            ${escapeHtml(roleLabel)}${msg.timestamp ? ` &bull; <span style="font-weight: 400; color: #64748b;">${escapeHtml(msg.timestamp)}</span>` : ""}
          </div>
          ${bodyHtml}
        </div>
      `;
    }).join("");

    const contactRowsHtml = hasValidLeadEmail
      ? `
        <tr>
          <td style="padding: 6px 0; color: #64748b; width: 150px; font-weight: 600;">Visitor Name:</td>
          <td style="padding: 6px 0; color: #0f172a; font-weight: 600;">${escapeHtml(safeLead.name || "Not provided")}</td>
        </tr>
        <tr>
          <td style="padding: 6px 0; color: #64748b; font-weight: 600;">Organization:</td>
          <td style="padding: 6px 0; color: #0f172a; font-weight: 600;">${escapeHtml(safeLead.organization || "Not provided")}</td>
        </tr>
        <tr>
          <td style="padding: 6px 0; color: #64748b; font-weight: 600;">Work Email:</td>
          <td style="padding: 6px 0;"><a href="mailto:${escapeHtml(safeLead.email)}" style="color: #2563eb; font-weight: 600; text-decoration: none;">${escapeHtml(safeLead.email)}</a></td>
        </tr>
        ${safeLead.notes ? `
        <tr>
          <td style="padding: 6px 0; color: #64748b; font-weight: 600; vertical-align: top;">Phone / Notes:</td>
          <td style="padding: 6px 0; color: #0f172a; white-space: pre-wrap;">${escapeHtml(safeLead.notes)}</td>
        </tr>` : ""}
      `
      : `
        <tr>
          <td style="padding: 6px 0; color: #64748b; width: 150px; font-weight: 600;">Visitor Contact:</td>
          <td style="padding: 6px 0; color: #475569;">Anonymous Visitor${analysis.extractedEmail ? ` (detected email in chat: ${escapeHtml(analysis.extractedEmail)})` : ""}</td>
        </tr>
      `;

    const emailHtml = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 640px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; color: #1e293b;">
        <div style="background-color: #0f172a; padding: 22px 24px; color: #ffffff;">
          <div style="font-size: 11px; font-family: monospace; letter-spacing: 0.1em; color: #38bdf8; text-transform: uppercase;">TimeCubic AI Assistant</div>
          <h1 style="margin: 6px 0 0 0; font-size: 19px; font-weight: 700; color: #ffffff;">Customer Q&amp;A Transcript &amp; Keyword Summary</h1>
          <div style="margin-top: 6px; font-size: 12px; color: #94a3b8;">
            Session: <span style="font-family: monospace; color: #f8fafc;">${escapeHtml(safeSessionId)}</span> &bull; Trigger: ${escapeHtml(triggerLabel)}
          </div>
        </div>

        <div style="padding: 24px; background-color: #ffffff;">
          <div style="margin-bottom: 16px;">
            <span style="display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; background-color: ${priorityColor.bg}; color: ${priorityColor.text}; border: 1px solid ${priorityColor.border};">
              Lead Priority: ${escapeHtml(analysis.leadScore)}
            </span>
            <span style="display: inline-block; margin-left: 8px; font-size: 12px; color: #64748b;">
              Page: <strong style="color: #0f172a; font-family: monospace;">${escapeHtml(safePage)}</strong> &bull; User Turns: <strong>${analysis.userTurnCount}</strong>
            </span>
          </div>

          <table style="width: 100%; border-collapse: collapse; font-size: 14px; margin-bottom: 16px;">
            ${contactRowsHtml}
            <tr>
              <td style="padding: 6px 0; color: #64748b; font-weight: 600;">Detected Products:</td>
              <td style="padding: 6px 0; color: #0f172a;">${escapeHtml(analysis.matchedProducts.join(", ") || "None specified")}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #64748b; font-weight: 600;">Detected Topics:</td>
              <td style="padding: 6px 0; color: #0f172a;">${escapeHtml(analysis.matchedTopics.join(", ") || "General inquiry")}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #64748b; font-weight: 600;">High-Intent Signals:</td>
              <td style="padding: 6px 0; color: #0f172a;">${escapeHtml(analysis.highIntentKeywords.join(", ") || "None")}</td>
            </tr>
          </table>

          ${hasValidLeadEmail ? `
          <div style="margin: 16px 0 22px 0;">
            <a href="mailto:${escapeHtml(safeLead.email)}?subject=Re:%20TimeCubic%20Timing%20Inquiry%20(${encodeURIComponent(topicSummary)})" style="display: inline-block; background-color: #2563eb; color: #ffffff; text-decoration: none; padding: 9px 18px; font-size: 13px; font-weight: 700; border-radius: 6px;">
              Reply to ${escapeHtml(safeLead.name || safeLead.email)} &rarr;
            </a>
          </div>` : ""}

          <div style="padding-top: 16px; border-top: 1px solid #e2e8f0;">
            <div style="font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; margin-bottom: 12px;">
              Full Conversation Transcript
            </div>
            ${transcriptHtml}
          </div>
        </div>

        <div style="background-color: #f8fafc; padding: 14px 24px; font-size: 11px; color: #94a3b8; border-top: 1px solid #e2e8f0; text-align: center;">
          Dispatched at ${timestamp} via TimeCubic AI Assistant &bull; North Andover, MA
        </div>
      </div>
    `;

    const plainTranscript = sanitizedMessages
      .map((m) => {
        const label = m.role === "user" ? (safeLead.name || "Visitor") : "TimeCubic AI";
        const body = m.role === "user" ? m.content : renderPlainTextMarkdown(m.content);
        return `[${label}]: ${body}`;
      })
      .join("\n\n");

    const plainText =
      `TimeCubic AI Assistant — Transcript (${safeSessionId})\n` +
      `==================================================\n` +
      `Trigger:            ${triggerLabel}\n` +
      `Lead Priority:      ${analysis.leadScore}\n` +
      `Page:               ${safePage}\n` +
      `Visitor Name:       ${safeLead.name || "Not provided"}\n` +
      `Organization:       ${safeLead.organization || "Not provided"}\n` +
      `Work Email:         ${safeLead.email || (analysis.extractedEmail ? `Detected: ${analysis.extractedEmail}` : "Anonymous")}\n` +
      (safeLead.notes ? `Phone / Notes:      ${safeLead.notes}\n` : "") +
      `Detected Products:  ${analysis.matchedProducts.join(", ") || "None"}\n` +
      `Detected Topics:    ${analysis.matchedTopics.join(", ") || "None"}\n` +
      `High-Intent:        ${analysis.highIntentKeywords.join(", ") || "None"}\n\n` +
      `Conversation:\n-------------\n${plainTranscript}\n\n` +
      `Timestamp: ${timestamp}`;

    const resendPayload = {
      from: configuredFrom,
      to: [recipientEmail],
      subject,
      html: emailHtml,
      text: plainText
    };
    const replyToAddress = hasValidLeadEmail
      ? safeLead.email
      : (analysis.extractedEmail && EMAIL_REGEX.test(analysis.extractedEmail) ? analysis.extractedEmail : null);
    if (replyToAddress) {
      resendPayload.reply_to = replyToAddress;
    }

    const shouldCcSender = Boolean(
      hasValidLeadEmail &&
      safeLead.email.toLowerCase() !== recipientEmail.toLowerCase()
    );
    if (shouldCcSender) {
      resendPayload.cc = [safeLead.email];
    }

    let ccSent = shouldCcSender;
    let resendResult = await sendResendEmail(resendApiKey, resendPayload);
    if (resendResult.timedOut) {
      return jsonResponse(
        {
          success: false,
          emailSent: false,
          error: "Email delivery service timed out. Please try again or email info@timecubic.com directly."
        },
        504,
        originCheck.corsOrigin
      );
    }

    let { res: resendRes, data: resendData } = resendResult;

    // If Resend rejects the CC'd copy (e.g. unverified sender domain restriction), retry once without cc
    if (!(resendRes.ok && resendData && resendData.id) && shouldCcSender) {
      const firstErrMsg = resendData?.message || "";
      const isAuthFailure =
        resendRes.status === 401 ||
        (/api key/i.test(firstErrMsg) && (resendRes.status === 400 || resendRes.status === 403));
      if (!isAuthFailure) {
        console.warn(`[Chat Transcript ${safeSessionId}] CC dispatch failed (${resendRes.status}), retrying without cc:`, firstErrMsg);
        const fallbackPayload = { ...resendPayload };
        delete fallbackPayload.cc;
        ccSent = false;
        resendResult = await sendResendEmail(resendApiKey, fallbackPayload);
        if (resendResult.timedOut) {
          return jsonResponse(
            {
              success: false,
              emailSent: false,
              error: "Email delivery service timed out. Please try again or email info@timecubic.com directly."
            },
            504,
            originCheck.corsOrigin
          );
        }
        resendRes = resendResult.res;
        resendData = resendResult.data;
      }
    }

    if (resendRes.ok && resendData && resendData.id) {
      return jsonResponse(
        {
          success: true,
          emailSent: true,
          ccSent,
          messageId: resendData.id,
          recipientMode
        },
        200,
        originCheck.corsOrigin
      );
    }

    const rawErrMsg = resendData?.message || "Failed to dispatch transcript via Resend";
    console.error(`[Chat Transcript ${safeSessionId}] Resend error (${resendRes.status}):`, rawErrMsg);
    const isInvalidResendKey =
      resendRes.status === 401 ||
      resendRes.status === 403 ||
      (resendRes.status === 400 && /api key is invalid/i.test(rawErrMsg));
    const errMsg = isInvalidResendKey
      ? "Email delivery service rejected RESEND_API_KEY. Please check RESEND_API_KEY in server configuration or email info@timecubic.com directly."
      : rawErrMsg;
    return jsonResponse(
      {
        success: false,
        emailSent: false,
        error: errMsg
      },
      502,
      originCheck.corsOrigin
    );
  } catch (err) {
    console.error("[Chat Transcript] Unexpected error:", err);
    return jsonResponse(
      {
        success: false,
        emailSent: false,
        error: "Internal server error"
      },
      500,
      originCheck.corsOrigin
    );
  }
}

async function sendResendEmail(resendApiKey, payload) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), RESEND_TIMEOUT_MS);
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${resendApiKey}`,
        "Content-Type": "application/json"
      },
      signal: controller.signal,
      body: JSON.stringify(payload)
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { timedOut: false, res, data };
  } catch (fetchErr) {
    if (fetchErr?.name === "AbortError") {
      return { timedOut: true, res: null, data: null };
    }
    throw fetchErr;
  } finally {
    clearTimeout(timeoutId);
  }
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
