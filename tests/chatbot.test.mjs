import test from "node:test";
import assert from "node:assert/strict";
import { analyzeConversation, buildSystemInstruction } from "../lib/chatbot-knowledge.js";
import { onRequestPost as chatPost } from "../functions/api/chat.js";
import { onRequestPost as transcriptPost } from "../functions/api/chat-transcript.js";

test("analyzeConversation detects products, topics, high-intent keywords, and lead scores", () => {
  const highIntent = analyzeConversation([
    { role: "user", content: "Do you have a low power Q100 or Q69 OCXO for LEO satellite holdover? Need a quote and custom pinout. Reach me at alice@aerospace.example" }
  ]);

  assert.ok(highIntent.matchedProducts.includes("Q100"));
  assert.ok(highIntent.matchedProducts.includes("Q69"));
  assert.ok(highIntent.matchedTopics.includes("low power"));
  assert.ok(highIntent.matchedTopics.includes("holdover"));
  assert.ok(highIntent.matchedTopics.includes("LEO / satellite"));
  assert.ok(highIntent.highIntentKeywords.includes("quote / RFQ"));
  assert.ok(highIntent.highIntentKeywords.includes("LEO / space / radiation"));
  assert.ok(highIntent.highIntentKeywords.includes("custom spec / pinout"));
  assert.equal(highIntent.extractedEmail, "alice@aerospace.example");
  assert.equal(highIntent.leadScore, "High");
  assert.equal(highIntent.shouldPromptLead, true);
  assert.equal(highIntent.promptReason, "high_intent");

  const lowScore = analyzeConversation([
    { role: "user", content: "Hello there" }
  ]);
  assert.equal(lowScore.leadScore, "Low");
  assert.equal(lowScore.shouldPromptLead, false);

  const mediumThreeTurns = analyzeConversation([
    { role: "user", content: "Tell me about Q50" },
    { role: "assistant", content: "Q50 is our low power OCXO." },
    { role: "user", content: "What is the phase noise?" },
    { role: "assistant", content: "-165 dBc/Hz std tabular floor." },
    { role: "user", content: "How does Allan deviation work?" }
  ]);
  assert.equal(mediumThreeTurns.leadScore, "Medium");
  assert.equal(mediumThreeTurns.shouldPromptLead, true);
  assert.equal(mediumThreeTurns.promptReason, "engaged_turns");
});

test("buildSystemInstruction includes current page and lead follow-up when triggered", () => {
  const prompt = buildSystemInstruction({
    currentPage: "/q100.html",
    shouldPromptLead: true,
    promptReason: "high_intent"
  });
  assert.match(prompt, /\/q100\.html/);
  assert.match(prompt, /LEAD FOLLOW-UP/);
  assert.match(prompt, /Q100/);
});

test("/api/chat validates empty messages, honeypot, missing API key, and 20-turn cap", async () => {
  const emptyRes = await chatPost({
    request: new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] })
    }),
    env: { GEMINI_API_KEY: "test-key" }
  });
  assert.equal(emptyRes.status, 400);

  let fetchCalled = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const hpRes = await chatPost({
      request: new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user", content: "spam" }],
          website_hp: "http://spam.example"
        })
      }),
      env: { GEMINI_API_KEY: "test-key" }
    });
    assert.equal(hpRes.status, 200);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const missingKeyRes = await chatPost({
    request: new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Hi" }] })
    }),
    env: {}
  });
  assert.equal(missingKeyRes.status, 503);

  const twentyOneTurns = Array.from({ length: 21 }, (_, idx) => ({
    role: "user",
    content: `Question ${idx + 1}`
  }));
  const capRes = await chatPost({
    request: new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: twentyOneTurns })
    }),
    env: { GEMINI_API_KEY: "test-key" }
  });
  assert.equal(capRes.status, 429);
});

test("/api/chat calls Gemini with x-goog-api-key header and returns reply + analysis", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedHeaders = null;
  let capturedBody = null;

  globalThis.fetch = async (url, init) => {
    capturedUrl = url;
    capturedHeaders = init.headers;
    capturedBody = JSON.parse(init.body);
    return new Response(JSON.stringify({
      candidates: [
        { content: { parts: [{ text: "Model Q100 uses <65 mW typical power." }] } }
      ]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const res = await chatPost({
      request: new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          page: "/products.html",
          messages: [{ role: "user", content: "What is Q100 low power spec?" }]
        })
      }),
      env: { GEMINI_API_KEY: "secret-gemini-key", GEMINI_MODEL: "gemini-2.5-flash" }
    });

    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.success, true);
    assert.equal(json.reply, "Model Q100 uses <65 mW typical power.");
    assert.equal(json.modelUsed, "gemini-2.5-flash");
    assert.ok(json.analysis.matchedProducts.includes("Q100"));
    assert.ok(!capturedUrl.includes("secret-gemini-key"), "API key must not be in URL query string");
    assert.equal(capturedHeaders["x-goog-api-key"], "secret-gemini-key");
    assert.equal(capturedBody.contents[0].role, "user");
    assert.equal(capturedBody.generationConfig.maxOutputTokens, 2048);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("/api/chat-transcript filters honeypot, skips 1-turn close, and sends Resend emails cleanly", async () => {
  const originalFetch = globalThis.fetch;
  const sentRequests = [];

  globalThis.fetch = async (url, init) => {
    sentRequests.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: "resend_msg_123" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  try {
    // 1. Honeypot filtered
    const hpRes = await transcriptPost({
      request: new Request("http://localhost/api/chat-transcript", {
        method: "POST",
        body: JSON.stringify({
          trigger: "lead_submitted",
          messages: [{ role: "user", content: "hi" }],
          lead: { email: "bot@spam.example" },
          website_hp: "filled"
        })
      }),
      env: { RESEND_API_KEY: "re_test" }
    });
    assert.equal(hpRes.status, 200);
    assert.equal((await hpRes.json()).skipped, "honeypot");

    // 2. Single-turn anonymous session_close skipped
    const skipRes = await transcriptPost({
      request: new Request("http://localhost/api/chat-transcript", {
        method: "POST",
        body: JSON.stringify({
          trigger: "session_close",
          messages: [{ role: "user", content: "hi" }]
        })
      }),
      env: { RESEND_API_KEY: "re_test" }
    });
    assert.equal(skipRes.status, 200);
    assert.equal((await skipRes.json()).skipped, "below_min_turns");
    assert.equal(sentRequests.length, 0);

    // 3. Two-turn session_close with text/plain beacon body falls back to info@timecubic.com
    const closeRes = await transcriptPost({
      request: new Request("http://localhost/api/chat-transcript", {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({
          sessionId: "TC-CHAT-TEST01",
          trigger: "session_close",
          page: "/q100.html",
          messages: [
            { role: "user", content: "Tell me about Q100 holdover" },
            { role: "assistant", content: "Optional ±1.0 ms over 60 days." },
            { role: "user", content: "How much power does it take?" }
          ]
        })
      }),
      env: { RESEND_API_KEY: "re_test" }
    });
    assert.equal(closeRes.status, 200);
    const closeJson = await closeRes.json();
    assert.equal(closeJson.emailSent, true);
    assert.equal(closeJson.recipientMode, "default");
    assert.deepEqual(sentRequests[0].body.to, ["info@timecubic.com"]);

    // 4. Lead submitted respects CHAT_NOTIFICATION_EMAIL override and sets reply_to
    const leadRes = await transcriptPost({
      request: new Request("http://localhost/api/chat-transcript", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "TC-CHAT-TEST02",
          trigger: "lead_submitted",
          page: "/q050.html",
          messages: [
            { role: "user", content: "Need a quote for Q50 10 MHz low phase noise" }
          ],
          lead: {
            name: "Dr. Bob",
            email: "bob@oceanlab.org",
            organization: "OceanLab",
            notes: "Qty 50"
          }
        })
      }),
      env: {
        RESEND_API_KEY: "re_test",
        NOTIFICATION_EMAIL: "info@timecubic.com",
        CHAT_NOTIFICATION_EMAIL: "tester@example.com"
      }
    });
    assert.equal(leadRes.status, 200);
    const leadJson = await leadRes.json();
    assert.equal(leadJson.emailSent, true);
    assert.equal(leadJson.recipientMode, "test_override");
    assert.deepEqual(sentRequests[1].body.to, ["tester@example.com"]);
    assert.equal(sentRequests[1].body.reply_to, "bob@oceanlab.org");
    assert.match(sentRequests[1].body.subject, /Chat Lead \| High/);
    assert.match(sentRequests[1].body.html, /OceanLab/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("/api/chat-transcript clarifies invalid RESEND_API_KEY errors from Resend", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    return new Response(JSON.stringify({
      statusCode: 400,
      message: "API key is invalid",
      name: "validation_error"
    }), { status: 400, headers: { "Content-Type": "application/json" } });
  };

  try {
    const res = await transcriptPost({
      request: new Request("http://localhost/api/chat-transcript", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "TC-CHAT-ERR01",
          trigger: "lead_submitted",
          page: "/index.html",
          messages: [{ role: "user", content: "Need Q100 pricing" }],
          lead: { name: "Test User", email: "user@example.com", organization: "TestCo" }
        })
      }),
      env: { RESEND_API_KEY: "re_invalid_test" }
    });
    assert.equal(res.status, 502);
    const json = await res.json();
    assert.equal(json.success, false);
    assert.equal(json.emailSent, false);
    assert.match(json.error, /RESEND_API_KEY/);
    assert.match(json.error, /info@timecubic\.com/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
