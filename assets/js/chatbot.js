(function () {
  "use strict";

  if (window.__tcChatbotLoaded) return;
  window.__tcChatbotLoaded = true;

  const STORAGE_KEY = "tc_chatbot_session_v1";
  const EXPAND_WORD_THRESHOLD = 100;
  const SEND_COOLDOWN_MS = 1200;
  const IDLE_SEND_DELAY_MS = 120000;
  const WELCOME_TEXT =
    "Hello! I'm TimeCubic's AI Timing Assistant. Ask me about our ultra-low power OCXOs (**Q100**, **Q100z**, **Q50**, **Q52**), low phase noise (**Q40**, **Q69-100M**), low g-sensitivity (**Q52L**, **Q69**), GNSS holdover (**Q200**), LEO small-satellite options, or general RF & timing concepts.";

  const STARTER_CHIPS = [
    "Compare Q100 vs CSAC for OBN",
    "Lowest phase noise 100 MHz OCXO?",
    "LEO satellite / wide-temp OCXO options?",
    "Request a quote or custom frequency"
  ];

  function createSessionId() {
    return "TC-CHAT-" + Math.random().toString(36).substring(2, 8).toUpperCase();
  }

  function defaultState() {
    return {
      sessionId: createSessionId(),
      messages: [],
      lead: { name: "", email: "", organization: "", notes: "" },
      leadCaptured: false,
      leadDismissed: false,
      showLeadCard: false,
      leadPromptMode: "send_now",
      leadCardTitle: "Connect with TimeCubic Engineering",
      lastExtractedEmail: "",
      lastEmailedUserTurns: 0,
      isOpen: false,
      sizeMode: "auto",
      sessionToken: "",
      sessionTokenExp: 0
    };
  }

  function countWords(text) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return 0;
    return trimmed.split(/\s+/).length;
  }

  function shouldUseExpandedLayout() {
    if (state.sizeMode === "expanded") return true;
    if (state.sizeMode === "compact") return false;
    return state.messages.some(
      (m) => m.role === "assistant" && countWords(m.content) > EXPAND_WORD_THRESHOLD
    );
  }

  function loadState() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      return { ...defaultState(), ...parsed };
    } catch {
      return defaultState();
    }
  }

  let state = loadState();
  let isBusy = false;
  let lastSendTimestamp = 0;
  let idleTimerId = null;
  let sessionConfigPromise = null;
  let pendingSessionPromise = null;
  let turnstileScriptPromise = null;
  let turnstileWidgetId = null;
  let turnstileCallbacks = null;

  function saveState() {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore storage quota errors
    }
  }

  function getUserTurnCount() {
    return state.messages.filter((m) => m.role === "user" && m.content && m.content.trim()).length;
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalizeAssistantMarkdownLinks(rawText) {
    return String(rawText || "")
      .replace(
        /\[([^\]\n()]{1,80}?)\s+\(((?:https?:\/\/[^\s)]+|(?:assets\/pdf\/)?[a-zA-Z0-9_.-]+\.(?:html|pdf)(?:#[a-zA-Z0-9_-]+)?))\)/g,
        "[$1]($2)"
      )
      .replace(/\[([^\]\n]+)\]\s+\(([^)\s]+)\)/g, "[$1]($2)")
      .replace(
        /\[([^\]\n]+)\]\s+((?:assets\/pdf\/)?[a-zA-Z0-9_.-]+\.(?:html|pdf)(?:#[a-zA-Z0-9_-]+)?)(?=$|[\s,.;:!?)])/g,
        "[$1]($2)"
      );
  }

  function resolveSafeSiteUrl(url) {
    const trimmed = String(url || "").trim();
    if (!trimmed) return null;
    if (/^(javascript|data|vbscript):/i.test(trimmed)) return null;
    if (trimmed.startsWith("//") || trimmed.includes("..")) return null;
    if (/^https?:\/\//i.test(trimmed)) {
      return /^https:\/\/(www\.)?timecubic\.com(\/|$)/i.test(trimmed) ? trimmed : null;
    }
    if (!/^[a-zA-Z0-9_./#-]+$/.test(trimmed)) return null;
    const withoutLeading = trimmed.replace(/^\/+/, "");
    const pathOnly = withoutLeading.split(/[?#]/)[0];
    if (pathOnly && !pathOnly.includes("/") && /\.pdf$/i.test(pathOnly)) {
      return `assets/pdf/${withoutLeading}`;
    }
    return trimmed;
  }

  function renderInlineMarkdown(escapedText) {
    // Links: [label](url)
    let out = escapedText.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match, label, rawUrl) => {
      const unescapedUrl = rawUrl.replace(/&amp;/g, "&").trim();
      const safeUrl = resolveSafeSiteUrl(unescapedUrl);
      if (!safeUrl) return label;
      const isPdf = /\.pdf($|[?#])/i.test(safeUrl);
      const targetAttr = isPdf || /^https?:\/\//i.test(safeUrl) ? ' target="_blank" rel="noopener noreferrer"' : "";
      return `<a href="${escapeHtml(safeUrl)}" class="tc-chat-link"${targetAttr}>${label}</a>`;
    });

    // Inline code: `code`
    out = out.replace(/`([^`]+)`/g, '<code class="tc-chat-code">$1</code>');
    // Bold: **text**
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    return out;
  }

  function parseTableCells(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
    return trimmed.split("|").map((cell) => cell.trim());
  }

  function isTableSeparatorLine(line) {
    if (!line || !line.includes("|")) return false;
    const cells = parseTableCells(line);
    return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c));
  }

  function renderMarkdown(rawText) {
    const escaped = escapeHtml(normalizeAssistantMarkdownLinks(rawText));
    const lines = escaped.split(/\r?\n/);
    const blocks = [];
    let listItems = [];
    let listTag = "";

    function flushList() {
      if (listItems.length > 0) {
        blocks.push(`<${listTag} class="tc-chat-list">` + listItems.join("") + `</${listTag}>`);
        listItems = [];
        listTag = "";
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Markdown pipe table (header + separator + body rows)
      if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
        flushList();
        const headers = parseTableCells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim().length > 0) {
          rows.push(parseTableCells(lines[i]));
          i++;
        }
        i--; // step back so loop increment lands on next line
        const thead = "<thead><tr>" + headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join("") + "</tr></thead>";
        const tbody = rows.length > 0
          ? "<tbody>" + rows.map((r) => "<tr>" + headers.map((_, idx) => `<td>${renderInlineMarkdown(r[idx] || "")}</td>`).join("") + "</tr>").join("") + "</tbody>"
          : "";
        blocks.push(`<div class="tc-chat-table-wrap"><table class="tc-chat-table">${thead}${tbody}</table></div>`);
        continue;
      }

      // Headings (#, ##, ###, ####)
      const headingMatch = line.match(/^\s*#{1,4}\s+(.+)$/);
      if (headingMatch) {
        flushList();
        blocks.push('<h4 class="tc-chat-h">' + renderInlineMarkdown(headingMatch[1]) + "</h4>");
        continue;
      }

      // Unordered list (- or *)
      const ulMatch = line.match(/^\s*[-*]\s+(.+)$/);
      if (ulMatch) {
        if (listTag && listTag !== "ul") flushList();
        listTag = "ul";
        listItems.push("<li>" + renderInlineMarkdown(ulMatch[1]) + "</li>");
        continue;
      }

      // Ordered list (1. )
      const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
      if (olMatch) {
        if (listTag && listTag !== "ol") flushList();
        listTag = "ol";
        listItems.push("<li>" + renderInlineMarkdown(olMatch[1]) + "</li>");
        continue;
      }

      flushList();
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        blocks.push("<p>" + renderInlineMarkdown(trimmed) + "</p>");
      }
    }
    flushList();
    return blocks.join("") || "<p></p>";
  }

  function injectStyles() {
    if (document.getElementById("tc-chatbot-styles")) return;
    const style = document.createElement("style");
    style.id = "tc-chatbot-styles";
    style.textContent = `
      #tc-chat-root {
        position: fixed;
        right: 20px;
        bottom: 20px;
        z-index: 9999;
        font-family: "gill-sans-nova", "Gill Sans", "Gill Sans MT", "Cabin", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        color: #0f172a;
        line-height: 1.5;
      }
      #tc-chat-launcher {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        background: #0f172a;
        color: #ffffff;
        border: 1px solid rgba(56, 189, 248, 0.35);
        border-radius: 9999px;
        padding: 12px 18px;
        cursor: pointer;
        box-shadow: 0 12px 30px -6px rgba(15, 23, 42, 0.45);
        transition: transform 0.18s ease, background-color 0.18s ease, box-shadow 0.18s ease;
        font-size: 14px;
        font-weight: 600;
      }
      #tc-chat-launcher:hover {
        background: #1e293b;
        transform: translateY(-2px);
        box-shadow: 0 16px 34px -6px rgba(37, 99, 235, 0.35);
      }
      .tc-chat-launcher-dot {
        width: 8px;
        height: 8px;
        border-radius: 9999px;
        background: #38bdf8;
        box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.25);
        flex-shrink: 0;
      }
      #tc-chat-panel {
        display: none;
        flex-direction: column;
        width: 420px;
        max-width: calc(100vw - 32px);
        height: min(580px, 80vh);
        height: min(580px, 80dvh);
        max-height: calc(100dvh - 32px);
        background: #ffffff;
        border: 1px solid #cbd5e1;
        border-radius: 16px;
        box-shadow: 0 24px 50px -12px rgba(15, 23, 42, 0.35);
        overflow: hidden;
        transition: width 0.25s ease, height 0.25s ease;
      }
      #tc-chat-panel.tc-chat-expanded {
        width: min(560px, calc(100vw - 32px));
        height: min(720px, 86vh);
        height: min(720px, 86dvh);
      }
      #tc-chat-panel.tc-chat-open {
        display: flex;
      }
      .tc-chat-header {
        background: #0f172a;
        color: #ffffff;
        padding: 14px 16px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        border-bottom: 1px solid #1e293b;
      }
      .tc-chat-title-wrap {
        display: flex;
        align-items: center;
        gap: 10px;
        min-width: 0;
      }
      .tc-chat-badge-icon {
        width: 34px;
        height: 34px;
        border-radius: 10px;
        background: linear-gradient(135deg, #2563eb, #0ea5e9);
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .tc-chat-title {
        font-size: 14px;
        font-weight: 700;
        color: #ffffff;
        margin: 0;
        line-height: 1.2;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .tc-chat-subtitle {
        font-size: 11px;
        font-family: "JetBrains Mono", monospace;
        color: #94a3b8;
        margin-top: 2px;
      }
      .tc-chat-header-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .tc-chat-hdr-btn {
        background: rgba(255, 255, 255, 0.08);
        color: #e2e8f0;
        border: 1px solid rgba(148, 163, 184, 0.25);
        border-radius: 7px;
        padding: 5px 8px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        transition: background 0.15s ease, color 0.15s ease;
      }
      .tc-chat-hdr-btn:hover {
        background: rgba(37, 99, 235, 0.45);
        color: #ffffff;
      }
      .tc-chat-close-btn {
        background: transparent;
        border: none;
        color: #94a3b8;
        cursor: pointer;
        padding: 4px 6px;
        font-size: 18px;
        line-height: 1;
        border-radius: 6px;
      }
      .tc-chat-close-btn:hover {
        color: #ffffff;
        background: rgba(255, 255, 255, 0.1);
      }
      .tc-chat-messages {
        position: relative;
        flex: 1;
        overflow-y: auto;
        padding: 14px;
        background: #f8fafc;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .tc-chat-msg {
        max-width: 88%;
        padding: 10px 13px;
        border-radius: 12px;
        font-size: 13.5px;
        word-wrap: break-word;
      }
      .tc-chat-msg p {
        margin: 0 0 6px 0;
      }
      .tc-chat-msg p:last-child {
        margin-bottom: 0;
      }
      .tc-chat-msg-bot {
        align-self: flex-start;
        background: #ffffff;
        color: #1e293b;
        border: 1px solid #e2e8f0;
        border-bottom-left-radius: 4px;
      }
      #tc-chat-panel.tc-chat-expanded .tc-chat-msg-bot {
        max-width: 94%;
        font-size: 14px;
        line-height: 1.6;
      }
      .tc-chat-msg-user {
        align-self: flex-end;
        background: #2563eb;
        color: #ffffff;
        border-bottom-right-radius: 4px;
      }
      #tc-chat-panel.tc-chat-expanded .tc-chat-msg-user {
        max-width: 80%;
      }
      .tc-chat-msg-system {
        align-self: center;
        max-width: 95%;
        background: #ecfdf5;
        color: #065f46;
        border: 1px solid #a7f3d0;
        font-size: 12.5px;
        text-align: center;
      }
      .tc-chat-msg-error {
        align-self: flex-start;
        background: #fef2f2;
        color: #991b1b;
        border: 1px solid #fecaca;
        font-size: 12.5px;
      }
      .tc-chat-list {
        margin: 4px 0 6px 0;
        padding-left: 18px;
      }
      .tc-chat-list li {
        margin-bottom: 3px;
      }
      .tc-chat-code {
        font-family: "JetBrains Mono", monospace;
        font-size: 12px;
        background: #f1f5f9;
        color: #0f172a;
        padding: 1px 4px;
        border-radius: 4px;
      }
      .tc-chat-link {
        color: #2563eb;
        font-weight: 600;
        text-decoration: underline;
      }
      .tc-chat-h {
        font-size: 13.5px;
        font-weight: 700;
        color: #0f172a;
        margin: 8px 0 4px 0;
      }
      .tc-chat-h:first-child {
        margin-top: 0;
      }
      .tc-chat-table-wrap {
        overflow-x: auto;
        margin: 8px 0;
        border: 1px solid #e2e8f0;
        border-radius: 8px;
      }
      .tc-chat-table {
        width: 100%;
        border-collapse: collapse;
        font-size: 12.5px;
        text-align: left;
      }
      .tc-chat-table th {
        background: #f1f5f9;
        color: #0f172a;
        font-weight: 700;
        padding: 6px 8px;
        border-bottom: 1px solid #cbd5e1;
      }
      .tc-chat-table td {
        padding: 6px 8px;
        border-bottom: 1px solid #f1f5f9;
        color: #334155;
        vertical-align: top;
      }
      .tc-chat-table tr:last-child td {
        border-bottom: none;
      }
      .tc-chat-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 2px;
      }
      .tc-chat-chip {
        background: #ffffff;
        border: 1px solid #cbd5e1;
        color: #1e40af;
        border-radius: 9999px;
        padding: 6px 11px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        text-align: left;
        transition: background 0.15s ease, border-color 0.15s ease;
      }
      .tc-chat-chip:hover {
        background: #eff6ff;
        border-color: #2563eb;
      }
      .tc-chat-typing {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 10px 14px;
      }
      .tc-chat-typing span {
        width: 6px;
        height: 6px;
        border-radius: 9999px;
        background: #64748b;
        animation: tcChatBounce 1.2s infinite ease-in-out;
      }
      .tc-chat-typing span:nth-child(2) { animation-delay: 0.15s; }
      .tc-chat-typing span:nth-child(3) { animation-delay: 0.3s; }
      @keyframes tcChatBounce {
        0%, 80%, 100% { transform: scale(0.7); opacity: 0.45; }
        40% { transform: scale(1); opacity: 1; }
      }
      .tc-chat-lead-card {
        background: #ffffff;
        border: 1px solid #bfdbfe;
        border-left: 4px solid #2563eb;
        border-radius: 10px;
        padding: 12px;
        box-shadow: 0 4px 12px rgba(15, 23, 42, 0.06);
      }
      .tc-chat-lead-title {
        font-size: 13px;
        font-weight: 700;
        color: #0f172a;
        margin: 0 0 4px 0;
      }
      .tc-chat-lead-desc {
        font-size: 12px;
        color: #475569;
        margin: 0 0 10px 0;
      }
      .tc-chat-input {
        width: 100%;
        box-sizing: border-box;
        border: 1px solid #cbd5e1;
        border-radius: 7px;
        padding: 7px 10px;
        font-size: 13px;
        margin-bottom: 7px;
        font-family: inherit;
        color: #0f172a;
        background: #ffffff;
      }
      .tc-chat-input:focus {
        outline: none;
        border-color: #2563eb;
        box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.15);
      }
      .tc-chat-hp {
        position: absolute;
        left: -9999px;
        width: 1px;
        height: 1px;
        opacity: 0;
        pointer-events: none;
      }
      .tc-chat-lead-actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-top: 4px;
      }
      .tc-chat-btn-primary {
        background: #2563eb;
        color: #ffffff;
        border: none;
        border-radius: 7px;
        padding: 7px 12px;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
      }
      .tc-chat-btn-primary:hover {
        background: #1d4ed8;
      }
      .tc-chat-btn-primary:disabled {
        opacity: 0.6;
        cursor: not-allowed;
      }
      .tc-chat-btn-ghost {
        background: transparent;
        color: #64748b;
        border: none;
        font-size: 12px;
        cursor: pointer;
        padding: 6px 8px;
      }
      .tc-chat-btn-ghost:hover {
        color: #0f172a;
      }
      .tc-chat-lead-err {
        font-size: 12px;
        color: #b91c1c;
        margin-bottom: 6px;
      }
      .tc-chat-footer {
        background: #ffffff;
        border-top: 1px solid #e2e8f0;
        padding: 10px 12px 8px 12px;
      }
      .tc-chat-compose {
        display: flex;
        align-items: flex-end;
        gap: 8px;
      }
      #tc-chat-textarea {
        flex: 1;
        resize: none;
        border: 1px solid #cbd5e1;
        border-radius: 10px;
        padding: 8px 11px;
        font-size: 13.5px;
        font-family: inherit;
        line-height: 1.4;
        max-height: 96px;
        min-height: 38px;
        box-sizing: border-box;
        color: #0f172a;
      }
      #tc-chat-textarea:focus {
        outline: none;
        border-color: #2563eb;
        box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.15);
      }
      #tc-chat-send {
        background: #2563eb;
        color: #ffffff;
        border: none;
        border-radius: 10px;
        width: 38px;
        height: 38px;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex-shrink: 0;
        transition: background 0.15s ease;
      }
      #tc-chat-send:hover:not(:disabled) {
        background: #1d4ed8;
      }
      #tc-chat-send:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .tc-chat-disclaimer {
        font-size: 10.5px;
        color: #64748b;
        margin-top: 6px;
        text-align: center;
      }
      .tc-turnstile-slot {
        min-height: 0;
        overflow: hidden;
      }
      @media (min-width: 1024px) {
        #tc-chat-panel {
          width: 430px;
          height: min(580px, 80dvh);
        }
        #tc-chat-panel.tc-chat-expanded {
          width: 640px;
          height: min(740px, 85vh);
          height: min(740px, 85dvh);
        }
      }
      @media (min-width: 1440px) {
        #tc-chat-panel {
          width: 440px;
          height: min(600px, 82dvh);
        }
        #tc-chat-panel.tc-chat-expanded {
          width: 720px;
          height: min(780px, 86vh);
          height: min(780px, 86dvh);
        }
      }
      @media (max-width: 639px) {
        #tc-chat-root {
          right: 8px;
          bottom: 8px;
        }
        .tc-chat-launcher-text {
          display: none;
        }
        #tc-chat-launcher {
          padding: 13px;
        }
        #tc-chat-size-btn {
          display: none;
        }
        .tc-chat-title {
          white-space: normal;
        }
        #tc-chat-panel,
        #tc-chat-panel.tc-chat-expanded {
          width: calc(100vw - 16px);
          max-width: calc(100vw - 16px);
          height: calc(100vh - 16px);
          height: calc(100dvh - 16px);
          max-height: calc(100dvh - 16px);
          border-radius: 12px;
        }
        .tc-chat-msg-bot {
          max-width: 94%;
        }
        #tc-chat-textarea,
        .tc-chat-input {
          font-size: 16px;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function buildWidgetDom() {
    if (document.getElementById("tc-chat-root")) return;
    const root = document.createElement("div");
    root.id = "tc-chat-root";
    root.innerHTML = `
      <button id="tc-chat-launcher" type="button" aria-label="Open TimeCubic AI Engineering Assistant" aria-expanded="false">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />
        </svg>
        <span class="tc-chat-launcher-text">Ask TimeCubic AI</span>
        <span class="tc-chat-launcher-dot" aria-hidden="true"></span>
      </button>

      <section id="tc-chat-panel" role="dialog" aria-label="TimeCubic AI Assistant">
        <div class="tc-chat-header">
          <div class="tc-chat-title-wrap">
            <div class="tc-chat-badge-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M3 12h3l3-7 4 14 3-7h5" />
              </svg>
            </div>
            <div>
              <h2 class="tc-chat-title">TimeCubic AI Assistant</h2>
              <div class="tc-chat-subtitle">Timing Engineering Q&amp;A</div>
            </div>
          </div>
          <div class="tc-chat-header-actions">
            <button type="button" id="tc-chat-eng-btn" class="tc-chat-hdr-btn" title="Send conversation to TimeCubic engineers">Send to Eng</button>
            <button type="button" id="tc-chat-reset-btn" class="tc-chat-hdr-btn" title="Start a new conversation">New</button>
            <button type="button" id="tc-chat-size-btn" class="tc-chat-hdr-btn" title="Expand chat window" aria-label="Expand chat window"></button>
            <button type="button" id="tc-chat-close-btn" class="tc-chat-close-btn" aria-label="Close chat">&times;</button>
          </div>
        </div>

        <div id="tc-chat-messages" class="tc-chat-messages" aria-live="polite"></div>

        <div class="tc-chat-footer">
          <div id="tc-turnstile-slot" class="tc-turnstile-slot"></div>
          <form id="tc-chat-form" class="tc-chat-compose" autocomplete="off">
            <input type="text" id="tc-chat-hp-main" class="tc-chat-hp" tabindex="-1" autocomplete="off" aria-hidden="true" />
            <textarea id="tc-chat-textarea" rows="1" maxlength="1000" placeholder="Ask about low power, phase noise, LEO, holdover..."></textarea>
            <button type="submit" id="tc-chat-send" aria-label="Send message">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z" />
              </svg>
            </button>
          </form>
          <div class="tc-chat-disclaimer">AI-assisted Q&amp;A &bull; Conversations may be reviewed by TimeCubic engineering.</div>
        </div>
      </section>
    `;
    document.body.appendChild(root);
  }

  function renderPanelSize() {
    const panel = document.getElementById("tc-chat-panel");
    const sizeBtn = document.getElementById("tc-chat-size-btn");
    if (!panel) return;
    const expanded = shouldUseExpandedLayout();
    panel.classList.toggle("tc-chat-expanded", expanded);
    if (sizeBtn) {
      const label = expanded ? "Compact view" : "Expand view";
      sizeBtn.setAttribute("title", label);
      sizeBtn.setAttribute("aria-label", label);
      sizeBtn.innerHTML = expanded
        ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7"/></svg>'
        : '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>';
    }
  }

  function renderPanelVisibility() {
    const launcher = document.getElementById("tc-chat-launcher");
    const panel = document.getElementById("tc-chat-panel");
    if (!launcher || !panel) return;
    if (state.isOpen) {
      panel.classList.add("tc-chat-open");
      renderPanelSize();
      launcher.style.display = "none";
      launcher.setAttribute("aria-expanded", "true");
    } else {
      panel.classList.remove("tc-chat-open");
      launcher.style.display = "inline-flex";
      launcher.setAttribute("aria-expanded", "false");
    }
  }

  function renderMessages(options = {}) {
    const container = document.getElementById("tc-chat-messages");
    if (!container) return;
    container.innerHTML = "";
    let lastBotEl = null;

    // Welcome bubble
    const welcome = document.createElement("div");
    welcome.className = "tc-chat-msg tc-chat-msg-bot";
    welcome.innerHTML = renderMarkdown(WELCOME_TEXT);
    container.appendChild(welcome);

    // Starter chips when conversation hasn't started
    if (state.messages.length === 0 && !isBusy) {
      const chipsWrap = document.createElement("div");
      chipsWrap.className = "tc-chat-chips";
      for (const chipText of STARTER_CHIPS) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tc-chat-chip";
        btn.textContent = chipText;
        btn.addEventListener("click", () => sendUserMessage(chipText));
        chipsWrap.appendChild(btn);
      }
      container.appendChild(chipsWrap);
    }

    // Conversation messages
    for (const msg of state.messages) {
      const div = document.createElement("div");
      if (msg.role === "user") {
        div.className = "tc-chat-msg tc-chat-msg-user";
        div.textContent = msg.content;
      } else if (msg.role === "system") {
        div.className = "tc-chat-msg tc-chat-msg-system";
        div.innerHTML = renderMarkdown(msg.content);
      } else if (msg.role === "error") {
        div.className = "tc-chat-msg tc-chat-msg-error";
        div.textContent = msg.content;
      } else {
        div.className = "tc-chat-msg tc-chat-msg-bot";
        div.innerHTML = renderMarkdown(msg.content);
        lastBotEl = div;
      }
      container.appendChild(div);
    }

    // Typing indicator
    if (isBusy) {
      const typing = document.createElement("div");
      typing.className = "tc-chat-msg tc-chat-msg-bot tc-chat-typing";
      typing.setAttribute("aria-label", "Assistant is typing");
      typing.innerHTML = "<span></span><span></span><span></span>";
      container.appendChild(typing);
    }

    // Inline lead capture card
    if (state.showLeadCard && !state.leadCaptured) {
      container.appendChild(buildLeadCard());
    }

    if (options.scrollToLastBot && lastBotEl) {
      container.scrollTop = Math.max(0, lastBotEl.offsetTop - 12);
    } else {
      container.scrollTop = container.scrollHeight;
    }
  }

  function buildLeadCard() {
    const card = document.createElement("div");
    card.className = "tc-chat-lead-card";
    const isSaveOnlyMode = state.leadPromptMode === "save_and_continue";
    const prefilledEmail = state.lead.email || state.lastExtractedEmail || "";
    const defaultTitle = isSaveOnlyMode
      ? "Share Your Name & Email to Keep Exploring"
      : "Connect with TimeCubic Engineering";
    const cardDesc = isSaveOnlyMode
      ? "Enter your name and work email so our engineers can follow up. We'll automatically send the full chat history (with a copy to you) once you stop chatting — feel free to keep asking!"
      : "Share your contact details so our North Andover timing engineers can follow up on your specs or send a quote.";
    const submitLabel = isSaveOnlyMode ? "Save & Continue Chatting" : "Send to Engineering";

    card.innerHTML = `
      <div class="tc-chat-lead-title">${escapeHtml(state.leadCardTitle || defaultTitle)}</div>
      <p class="tc-chat-lead-desc">${escapeHtml(cardDesc)}</p>
      <form id="tc-chat-lead-form">
        <input type="text" id="tc-lead-hp" class="tc-chat-hp" tabindex="-1" autocomplete="off" aria-hidden="true" />
        <input type="text" id="tc-lead-name" class="tc-chat-input" placeholder="Your Name *" maxlength="120" required value="${escapeHtml(state.lead.name)}" />
        <input type="email" id="tc-lead-email" class="tc-chat-input" placeholder="Work Email *" maxlength="160" required value="${escapeHtml(prefilledEmail)}" />
        <input type="text" id="tc-lead-org" class="tc-chat-input" placeholder="Organization / Company" maxlength="160" value="${escapeHtml(state.lead.organization)}" />
        <input type="text" id="tc-lead-notes" class="tc-chat-input" placeholder="Phone or Target Qty / Freq (optional)" maxlength="300" value="${escapeHtml(state.lead.notes)}" />
        <div id="tc-lead-err" class="tc-chat-lead-err" style="display:none;"></div>
        <div class="tc-chat-lead-actions">
          <button type="button" id="tc-lead-dismiss" class="tc-chat-btn-ghost">Maybe later</button>
          <button type="submit" id="tc-lead-submit" class="tc-chat-btn-primary">${escapeHtml(submitLabel)}</button>
        </div>
      </form>
    `;

    const form = card.querySelector("#tc-chat-lead-form");
    const dismissBtn = card.querySelector("#tc-lead-dismiss");
    const errEl = card.querySelector("#tc-lead-err");
    const submitBtn = card.querySelector("#tc-lead-submit");

    dismissBtn.addEventListener("click", () => {
      state.showLeadCard = false;
      state.leadDismissed = true;
      saveState();
      renderMessages();
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      errEl.style.display = "none";

      const name = card.querySelector("#tc-lead-name").value.trim();
      const email = card.querySelector("#tc-lead-email").value.trim();
      const organization = card.querySelector("#tc-lead-org").value.trim();
      const notes = card.querySelector("#tc-lead-notes").value.trim();
      const hp = card.querySelector("#tc-lead-hp").value.trim();

      if (!name) {
        errEl.textContent = "Please enter your name.";
        errEl.style.display = "block";
        return;
      }

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        errEl.textContent = "Please enter a valid work email address.";
        errEl.style.display = "block";
        return;
      }

      state.lead = { name, email, organization, notes };
      submitBtn.disabled = true;
      submitBtn.textContent = isSaveOnlyMode ? "Saving..." : "Sending...";

      try {
        if (isSaveOnlyMode) {
          state.leadCaptured = true;
          state.showLeadCard = false;
          state.messages.push({
            role: "system",
            content: `Thanks, ${name}! Your details are saved — feel free to ask more questions about specs, product comparisons, datasheets, or custom requirements. We'll automatically send your full chat history to TimeCubic Engineering (with a copy to your email) once you finish chatting.`,
            timestamp: new Date().toISOString()
          });
          saveState();
          renderMessages();
          ensureSessionToken().catch(() => {});
          scheduleIdleTranscriptSend();
          const textarea = document.getElementById("tc-chat-textarea");
          if (textarea && state.isOpen) textarea.focus();
          return;
        }

        const data = await sendTranscriptRequest({
          sessionId: state.sessionId,
          trigger: "lead_submitted",
          page: window.location.pathname || "/",
          messages: getTranscriptMessages(),
          lead: state.lead,
          website_hp: hp
        });

        state.leadCaptured = true;
        state.showLeadCard = false;
        state.lastEmailedUserTurns = getUserTurnCount();
        state.messages.push({
          role: "system",
          content: data.ccSent
            ? "Sent to TimeCubic Engineering (a copy has also been sent to your email). Feel free to keep asking any more questions — any follow-up chat will also be shared with our team when you finish!"
            : "Sent to TimeCubic Engineering. Feel free to keep asking any more questions — any follow-up chat will also be shared with our team when you finish!",
          timestamp: new Date().toISOString()
        });
        saveState();
        renderMessages();
        const textarea = document.getElementById("tc-chat-textarea");
        if (textarea && state.isOpen) textarea.focus();
      } catch (err) {
        errEl.textContent = err.message || "Unable to send. Please email info@timecubic.com directly.";
        errEl.style.display = "block";
        submitBtn.disabled = false;
        submitBtn.textContent = submitLabel;
      }
    });

    return card;
  }

  function getTranscriptMessages() {
    return state.messages.filter((m) => m.role === "user" || m.role === "assistant");
  }

  function clearIdleTimer() {
    if (idleTimerId !== null) {
      clearTimeout(idleTimerId);
      idleTimerId = null;
    }
  }

  function scheduleIdleTranscriptSend() {
    clearIdleTimer();
    const userTurns = getUserTurnCount();
    const shouldSchedule =
      ((state.leadCaptured && userTurns > 0) || userTurns >= 3) &&
      userTurns > state.lastEmailedUserTurns;
    if (!shouldSchedule) return;

    idleTimerId = setTimeout(() => {
      idleTimerId = null;
      if (!isBusy) {
        dispatchTranscriptNow("chat_idle", { silentOnNoop: true });
      }
    }, IDLE_SEND_DELAY_MS);
  }

  async function sendTranscriptRequest(payload) {
    let token = await ensureSessionToken();
    const postTranscript = (sessionTok) =>
      fetch("/api/chat-transcript", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(sessionTok ? { "X-TC-Chat-Session": sessionTok } : {})
        },
        body: JSON.stringify({
          ...payload,
          sessionToken: sessionTok || undefined
        })
      });

    let res = await postTranscript(token);
    let data = await res.json();
    if (res.status === 403 && data && data.code === "SESSION_INVALID") {
      token = await ensureSessionToken(true);
      res = await postTranscript(token);
      data = await res.json();
    }
    if (!res.ok || !data.success) {
      throw new Error((data && data.error) || "Could not send details right now.");
    }
    return data;
  }

  async function dispatchTranscriptNow(trigger, { silentOnNoop = false } = {}) {
    const userTurns = getUserTurnCount();
    if (userTurns <= state.lastEmailedUserTurns || userTurns === 0) {
      return { skipped: true };
    }
    try {
      const data = await sendTranscriptRequest({
        sessionId: state.sessionId,
        trigger,
        page: window.location.pathname || "/",
        messages: getTranscriptMessages(),
        lead: state.leadCaptured ? state.lead : null
      });
      state.lastEmailedUserTurns = userTurns;
      if (trigger === "send_to_engineering" || (trigger === "chat_idle" && state.leadCaptured)) {
        const prefix =
          trigger === "chat_idle"
            ? "Your chat transcript has been automatically sent to TimeCubic Engineering"
            : "Updated chat transcript sent to TimeCubic Engineering";
        state.messages.push({
          role: "system",
          content: data.ccSent
            ? `${prefix} (a copy has also been sent to your email). Feel free to ask more questions anytime!`
            : `${prefix}. Feel free to ask more questions anytime!`,
          timestamp: new Date().toISOString()
        });
      }
      saveState();
      renderMessages();
      return data;
    } catch (err) {
      if (!silentOnNoop) {
        state.messages.push({
          role: "error",
          content: (err && err.message) || "Unable to send transcript right now. Please email info@timecubic.com.",
          timestamp: new Date().toISOString()
        });
        saveState();
        renderMessages();
      }
      return { skipped: false, error: err };
    }
  }

  function getSessionConfig() {
    if (!sessionConfigPromise) {
      sessionConfigPromise = fetch("/api/chat-session", { method: "GET" })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null);
    }
    return sessionConfigPromise;
  }

  function loadTurnstileScript() {
    if (window.turnstile) return Promise.resolve(window.turnstile);
    if (!turnstileScriptPromise) {
      turnstileScriptPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.async = true;
        script.defer = true;
        script.onload = () => {
          if (window.turnstile) resolve(window.turnstile);
          else reject(new Error("Turnstile API unavailable."));
        };
        script.onerror = () => {
          turnstileScriptPromise = null;
          reject(new Error("Failed to load security verification script."));
        };
        document.head.appendChild(script);
      });
    }
    return turnstileScriptPromise;
  }

  async function obtainTurnstileToken(siteKey) {
    const turnstile = await loadTurnstileScript();
    const slot = document.getElementById("tc-turnstile-slot");
    if (!slot) throw new Error("Verification container missing.");

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        turnstileCallbacks = null;
        reject(new Error("Security verification timed out. Please try again."));
      }, 20000);

      turnstileCallbacks = {
        resolve: (tok) => {
          clearTimeout(timeoutId);
          turnstileCallbacks = null;
          resolve(tok);
        },
        reject: (err) => {
          clearTimeout(timeoutId);
          turnstileCallbacks = null;
          reject(err);
        }
      };

      if (turnstileWidgetId === null) {
        turnstileWidgetId = turnstile.render(slot, {
          sitekey: siteKey,
          appearance: "interaction-only",
          execution: "execute",
          callback: (tok) => {
            if (turnstileCallbacks) turnstileCallbacks.resolve(tok);
          },
          "error-callback": () => {
            if (turnstileCallbacks) turnstileCallbacks.reject(new Error("Security verification failed. Please retry."));
          },
          "expired-callback": () => {
            if (turnstileCallbacks) turnstileCallbacks.reject(new Error("Security verification expired. Please retry."));
          }
        });
      } else {
        turnstile.reset(turnstileWidgetId);
      }

      turnstile.execute(turnstileWidgetId);
    });
  }

  async function ensureSessionToken(forceRefresh = false) {
    if (!forceRefresh && state.sessionToken && state.sessionTokenExp > Date.now() + 60000) {
      return state.sessionToken;
    }
    if (pendingSessionPromise && !forceRefresh) {
      return pendingSessionPromise;
    }

    const runner = (async () => {
      const cfg = await getSessionConfig();
      let turnstileToken = null;
      if (cfg && cfg.turnstileEnabled && cfg.turnstileSiteKey) {
        turnstileToken = await obtainTurnstileToken(cfg.turnstileSiteKey);
      }

      const res = await fetch("/api/chat-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: state.sessionId,
          turnstileToken
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success || !data.sessionToken) {
        throw new Error((data && data.error) || "Unable to verify chat session.");
      }
      if (data.sessionId) state.sessionId = data.sessionId;
      state.sessionToken = data.sessionToken;
      state.sessionTokenExp = Date.now() + (Number(data.expiresInSec) || 1800) * 1000;
      saveState();
      return state.sessionToken;
    })();

    pendingSessionPromise = runner;
    try {
      return await runner;
    } finally {
      if (pendingSessionPromise === runner) {
        pendingSessionPromise = null;
      }
    }
  }

  async function sendUserMessage(rawText) {
    const text = String(rawText || "").trim();
    if (!text || isBusy) return;
    if (Date.now() - lastSendTimestamp < SEND_COOLDOWN_MS) return;
    lastSendTimestamp = Date.now();
    clearIdleTimer();

    const hpEl = document.getElementById("tc-chat-hp-main");
    const hpVal = hpEl ? hpEl.value.trim() : "";

    state.messages.push({
      role: "user",
      content: text,
      timestamp: new Date().toISOString()
    });
    isBusy = true;
    saveState();
    renderMessages();

    const textarea = document.getElementById("tc-chat-textarea");
    const sendBtn = document.getElementById("tc-chat-send");
    if (textarea) {
      textarea.value = "";
      textarea.style.height = "auto";
    }
    if (sendBtn) sendBtn.disabled = true;

    let scrollToLastBot = false;
    try {
      const apiHistory = getTranscriptMessages().map((m) => ({
        role: m.role,
        content: m.content
      }));

      let token = await ensureSessionToken();
      const postChat = (sessionTok) =>
        fetch("/api/chat", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(sessionTok ? { "X-TC-Chat-Session": sessionTok } : {})
          },
          body: JSON.stringify({
            sessionId: state.sessionId,
            sessionToken: sessionTok || undefined,
            messages: apiHistory,
            page: window.location.pathname || "/",
            leadCaptured: state.leadCaptured,
            leadDismissed: state.leadDismissed,
            website_hp: hpVal
          })
        });

      let res = await postChat(token);
      let data = await res.json();
      if (res.status === 403 && data && data.code === "SESSION_INVALID") {
        token = await ensureSessionToken(true);
        res = await postChat(token);
        data = await res.json();
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Unable to reach TimeCubic AI right now.");
      }

      state.messages.push({
        role: "assistant",
        content: data.reply,
        timestamp: new Date().toISOString()
      });

      if (countWords(data.reply) > EXPAND_WORD_THRESHOLD) {
        scrollToLastBot = true;
      }

      if (data.analysis) {
        if (data.analysis.extractedEmail && !state.lastExtractedEmail) {
          state.lastExtractedEmail = data.analysis.extractedEmail;
        }
        if (data.analysis.shouldPromptLead && !state.leadCaptured && !state.leadDismissed) {
          state.showLeadCard = true;
          state.leadPromptMode =
            data.analysis.promptReason === "engaged_turns" ? "save_and_continue" : "send_now";
          state.leadCardTitle =
            data.analysis.promptReason === "high_intent"
              ? "Get Engineering Specs or a Quote"
              : "Share Your Name & Email to Keep Exploring";
        }
      }
    } catch (err) {
      state.messages.push({
        role: "error",
        content: (err && err.message) || "Connection error. Please try again or email info@timecubic.com.",
        timestamp: new Date().toISOString()
      });
    } finally {
      isBusy = false;
      if (sendBtn) sendBtn.disabled = false;
      saveState();
      renderPanelSize();
      renderMessages({ scrollToLastBot });
      scheduleIdleTranscriptSend();
      if (textarea && state.isOpen) textarea.focus();
    }
  }

  function dispatchCloseBeacon() {
    clearIdleTimer();
    const userTurns = getUserTurnCount();
    const shouldSend = (userTurns >= 2 || (state.leadCaptured && userTurns > 0)) && userTurns > state.lastEmailedUserTurns;
    if (!shouldSend) return;
    const host = window.location.hostname;
    const isLocal = host === "localhost" || host === "127.0.0.1";
    if (!state.sessionToken && !isLocal) return;

    const payload = {
      sessionId: state.sessionId,
      sessionToken: state.sessionToken || undefined,
      trigger: "session_close",
      page: window.location.pathname || "/",
      messages: getTranscriptMessages(),
      lead: state.leadCaptured ? state.lead : null
    };

    state.lastEmailedUserTurns = userTurns;
    saveState();

    const bodyStr = JSON.stringify(payload);
    if (navigator.sendBeacon) {
      const blob = new Blob([bodyStr], { type: "application/json" });
      navigator.sendBeacon("/api/chat-transcript", blob);
    } else if (window.fetch) {
      fetch("/api/chat-transcript", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: bodyStr,
        keepalive: true
      }).catch(() => {});
    }
  }

  function wireEvents() {
    const launcher = document.getElementById("tc-chat-launcher");
    const closeBtn = document.getElementById("tc-chat-close-btn");
    const sizeBtn = document.getElementById("tc-chat-size-btn");
    const resetBtn = document.getElementById("tc-chat-reset-btn");
    const engBtn = document.getElementById("tc-chat-eng-btn");
    const form = document.getElementById("tc-chat-form");
    const textarea = document.getElementById("tc-chat-textarea");

    launcher.addEventListener("click", () => {
      state.isOpen = true;
      saveState();
      renderPanelVisibility();
      renderMessages();
      ensureSessionToken().catch(() => {});
      if (textarea) textarea.focus();
    });

    closeBtn.addEventListener("click", () => {
      state.isOpen = false;
      saveState();
      renderPanelVisibility();
    });

    if (sizeBtn) {
      sizeBtn.addEventListener("click", () => {
        state.sizeMode = shouldUseExpandedLayout() ? "compact" : "expanded";
        saveState();
        renderPanelSize();
      });
    }

    engBtn.addEventListener("click", () => {
      if (state.leadCaptured) {
        if (getUserTurnCount() > state.lastEmailedUserTurns) {
          dispatchTranscriptNow("send_to_engineering");
          return;
        }
        state.messages.push({
          role: "system",
          content: "Your contact details are saved and your latest conversation has already been sent to TimeCubic Engineering. Feel free to keep asking more questions anytime!",
          timestamp: new Date().toISOString()
        });
      } else {
        state.leadDismissed = false;
        state.leadPromptMode = "send_now";
        state.showLeadCard = true;
        state.leadCardTitle = "Send Conversation to TimeCubic Engineering";
      }
      saveState();
      renderMessages();
    });

    resetBtn.addEventListener("click", () => {
      dispatchCloseBeacon();
      state = { ...defaultState(), isOpen: true };
      saveState();
      renderPanelSize();
      renderMessages();
      ensureSessionToken().catch(() => {});
      if (textarea) textarea.focus();
    });

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (textarea) sendUserMessage(textarea.value);
    });

    textarea.addEventListener("input", () => {
      textarea.style.height = "auto";
      textarea.style.height = Math.min(textarea.scrollHeight, 96) + "px";
      if (idleTimerId !== null) {
        scheduleIdleTranscriptSend();
      }
    });

    textarea.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendUserMessage(textarea.value);
      }
    });

    window.addEventListener("pagehide", dispatchCloseBeacon);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        dispatchCloseBeacon();
      }
    });
  }

  function init() {
    injectStyles();
    buildWidgetDom();
    wireEvents();
    renderPanelVisibility();
    renderMessages();
    scheduleIdleTranscriptSend();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
