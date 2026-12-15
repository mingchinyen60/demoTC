# TimeCubic AI Chatbot — Local Setup & Deployment Guide

This branch (`dev-chatbot`) adds a floating AI Timing Engineering Assistant across TimeCubic's customer-facing pages, backed by Cloudflare Pages Functions and Google Gemini.

---

## 1. Add Your Keys Locally (Never Uploaded to GitHub)

Your repository's `.gitignore` already excludes `.dev.vars` and `.env` so API keys stay only on your computer.

Open your local `.dev.vars` file in the project root and add:

```ini
GEMINI_API_KEY=your_actual_gemini_api_key_here
GEMINI_MODEL=gemini-2.5-flash
```

### Optional: Test Transcript Emails Safely
While testing on `dev-chatbot`, you can route chat transcripts to your own inbox instead of `info@timecubic.com` by adding this line to `.dev.vars`:

```ini
CHAT_NOTIFICATION_EMAIL=your_test_email@example.com
```

When `CHAT_NOTIFICATION_EMAIL` is omitted (such as in Cloudflare Production), transcripts automatically go to `NOTIFICATION_EMAIL` or `info@timecubic.com`.

> **Resend Sender Note:** Make sure `RESEND_API_KEY` is also present in `.dev.vars` (same key used by `/api/rfq`). If `RESEND_FROM` uses `onboarding@resend.dev`, Resend only allows sending to your verified Resend account email until `timecubic.com` is verified as a sending domain in Resend.

---

## 2. Run & Test Locally

Start the local dev server (zero extra installs needed):

```powershell
npm run dev
```

Then open **http://localhost:8788** in your browser and click the **"Ask TimeCubic AI"** button in the bottom-right corner.

### Quick Test Checklist
1. **Product Q&A:** Click `"Compare Q100 vs CSAC for OBN"` — verify exact specs (<65 mW typ., ±1.0 ms 60-day optional holdover) and datasheet/page links appear.
2. **General Engineering + LEO:** Ask `"What is Allan deviation and do you have a LEO OCXO?"` — verify it explains Allan deviation and references Q69 / Q69-100M + custom engineering.
3. **Smart Lead Capture:** Mention `"quote"`, `"pricing"`, or `"custom frequency"` (or ask 3+ questions) — verify the inline contact form appears. Submit Name, Work Email, and Organization and check your inbox.
4. **Automatic Tab-Close Transcript:** Start a fresh chat (`New`), ask 2+ questions without submitting the form, then close or switch away from the tab — verify the consolidated transcript + detected keywords arrive by email.

---

## 3. Deploy to Cloudflare Pages (`dev-chatbot` Preview)

1. Push the branch when you are ready:
   ```powershell
   git add .
   git commit -m "Add Gemini AI customer Q&A chatbot"
   git push -u origin dev-chatbot
   ```
2. In **Cloudflare Pages** -> your TimeCubic project -> **Settings -> Environment variables**:
   - Add `GEMINI_API_KEY` (as a **Secret**) to both **Preview** and **Production**.
   - Optionally add `GEMINI_MODEL` (`gemini-2.5-flash`).
   - Verify `RESEND_API_KEY` and `NOTIFICATION_EMAIL` (`info@timecubic.com`) are configured.
3. Cloudflare Pages will build a Preview URL for `dev-chatbot` so you can test online before merging into `development` or `production`.
