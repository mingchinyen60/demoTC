import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8"
};

function parseEnvFile(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return vars;
}

function loadLocalEnv() {
  const envVars = parseEnvFile(path.join(ROOT_DIR, ".env"));
  const devVars = parseEnvFile(path.join(ROOT_DIR, ".dev.vars"));
  return { ...envVars, ...devVars };
}

const API_ROUTES = {
  "/api/chat": path.join(ROOT_DIR, "functions", "api", "chat.js"),
  "/api/chat-session": path.join(ROOT_DIR, "functions", "api", "chat-session.js"),
  "/api/chat-transcript": path.join(ROOT_DIR, "functions", "api", "chat-transcript.js"),
  "/api/rfq": path.join(ROOT_DIR, "functions", "api", "rfq.js")
};

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function handleApi(req, res, pathname) {
  const env = loadLocalEnv();
  const handlerPath = API_ROUTES[pathname];
  if (!handlerPath || !fs.existsSync(handlerPath)) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: "API route not found" }));
    return;
  }

  const mod = await import(pathToFileURL(handlerPath).href);
  const method = (req.method || "GET").toUpperCase();
  const origin = `http://${req.headers.host || "localhost"}`;
  const url = `${origin}${req.url}`;

  let response;
  if (method === "OPTIONS" && typeof mod.onRequestOptions === "function") {
    response = await mod.onRequestOptions({
      request: new Request(url, { method: "OPTIONS", headers: req.headers }),
      env
    });
  } else if (method === "GET" && typeof mod.onRequestGet === "function") {
    response = await mod.onRequestGet({
      request: new Request(url, { method: "GET", headers: req.headers }),
      env
    });
  } else if (method === "POST" && typeof mod.onRequestPost === "function") {
    const bodyBuffer = await readRequestBody(req);
    const request = new Request(url, {
      method: "POST",
      headers: req.headers,
      body: bodyBuffer
    });
    response = await mod.onRequestPost({ request, env });
  } else {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: `Method ${method} not allowed` }));
    return;
  }

  const responseHeaders = {};
  response.headers.forEach((value, key) => {
    responseHeaders[key] = value;
  });
  const responseBuffer = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, responseHeaders);
  res.end(responseBuffer);
}

function resolveStaticPath(pathname) {
  let cleanPath = decodeURIComponent(pathname.split("?")[0]);
  if (cleanPath === "/") cleanPath = "/index.html";

  const candidate = path.normalize(path.join(ROOT_DIR, cleanPath));
  if (!candidate.startsWith(ROOT_DIR)) return null;

  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return candidate;
  }
  if (!path.extname(candidate)) {
    const htmlCandidate = candidate + ".html";
    if (fs.existsSync(htmlCandidate) && fs.statSync(htmlCandidate).isFile()) {
      return htmlCandidate;
    }
  }
  return null;
}

const localEnv = loadLocalEnv();
const port = Number(process.env.PORT || 8788);

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = reqUrl.pathname;

    if (pathname.startsWith("/api/")) {
      await handleApi(req, res, pathname);
      return;
    }

    const filePath = resolveStaticPath(pathname);
    if (!filePath) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404 Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const mimeType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": mimeType });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: err?.message || "Dev server error" }));
  }
});

server.listen(port, () => {
  const hasGemini = Boolean(localEnv.GEMINI_API_KEY);
  const hasResend = Boolean(localEnv.RESEND_API_KEY);
  const hasTurnstile = Boolean(localEnv.TURNSTILE_SITE_KEY && localEnv.TURNSTILE_SECRET_KEY);
  const hasAiGateway = Boolean(localEnv.GEMINI_API_BASE_URL);
  const model = localEnv.GEMINI_MODEL || "gemini-2.5-flash";
  const chatRecipient = localEnv.CHAT_NOTIFICATION_EMAIL || localEnv.NOTIFICATION_EMAIL || "info@timecubic.com";

  console.log(`\nTimeCubic local dev server running at http://localhost:${port}`);
  console.log(`- GEMINI_API_KEY configured: ${hasGemini ? "yes" : "NO (add GEMINI_API_KEY to .dev.vars)"}`);
  console.log(`- GEMINI_MODEL: ${model}`);
  console.log(`- RESEND_API_KEY configured: ${hasResend ? "yes" : "NO (add RESEND_API_KEY to .dev.vars)"}`);
  console.log(`- Turnstile bot check: ${hasTurnstile ? "enabled" : "off locally (enable via TURNSTILE_SITE_KEY + TURNSTILE_SECRET_KEY)"}`);
  console.log(`- Cloudflare AI Gateway URL: ${hasAiGateway ? localEnv.GEMINI_API_BASE_URL : "direct Google API"}`);
  console.log(`- Chat transcript recipient: ${chatRecipient}\n`);
});
