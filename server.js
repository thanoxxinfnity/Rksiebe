import express from "express";
import cors from "cors";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";

const app = express();
app.use(cors());
app.use(express.json({ limit: "20mb" }));

const PORT = process.env.PORT || 8000;
const MAX_TEXT_CHARS = 100000;
const DELIVERED_TTL_MS = 10 * 60 * 1000;
const UNDELIVERED_TTL_MS = 30 * 60 * 1000;

const tasks = new Map();
const learnedFormats = new Map();

function sanitizeError(err, apiKey) {
  let msg = String(err?.message || err || "Unknown gateway error");
  if (apiKey && apiKey.length > 4) {
    msg = msg.split(apiKey).join("[REDACTED]");
  }
  msg = msg.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]");
  msg = msg.replace(/(sk-|AQ\.|AIza)[A-Za-z0-9._-]+/g, "[REDACTED]");
  return msg.slice(0, 1000);
}

function truncateSafe(str, max = MAX_TEXT_CHARS) {
  if (!str) return "";
  const s = String(str);
  return s.length > max ? s.slice(0, max) + "\n...[truncated]" : s;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, task] of tasks.entries()) {
    if (task.deliveredAt && now - task.deliveredAt >= DELIVERED_TTL_MS) {
      tasks.delete(id);
    } else if (!task.deliveredAt && now - task.updatedAt >= UNDELIVERED_TTL_MS) {
      tasks.delete(id);
    }
  }
}, 60 * 1000);

function toEnglishSearchKeywords(rawQuery) {
  const text = String(rawQuery || "").trim();
  if (!text) return "";

  const stopWords = new Set([
    "hai", "hain", "ho", "ka", "ki", "ke", "ko", "me", "mein", "se", "par", "aur",
    "kya", "kaise", "kyu", "kyun", "kab", "kahan", "batao", "bata", "karo", "bana",
    "banaye", "banana", "ha", "baba", "ji", "bro", "yar", "yaar", "mujhe", "humko",
    "apna", "mera", "tera", "ek", "wala", "wali", "wale", "please", "pls", "the",
    "is", "are", "a", "an", "to", "for", "of", "in", "on", "with", "how", "what"
  ]);

  const hinglishMap = {
    application: "mobile app development",
    app: "app development",
    website: "website development",
    mausam: "weather today",
    khabar: "latest news",
    news: "latest news",
    paise: "earn money online",
    game: "game development",
    ai: "artificial intelligence"
  };

  const asciiWords = text
    .replace(/[^\x00-\x7F]/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9\s.-]/g, " ")
    .split(/\s+/)
    .filter(w => w.length > 1 && !stopWords.has(w));

  const mapped = asciiWords.map(w => hinglishMap[w] || w);
  const uniqueKeywords = [...new Set(mapped.join(" ").split(/\s+/))].slice(0, 6);
  return uniqueKeywords.join(" ").trim();
}

async function runCloudSearch(searchUrl, rawQuery) {
  if (!searchUrl || !rawQuery) return "";
  const shortEnglishQuery = toEnglishSearchKeywords(rawQuery);
  if (!shortEnglishQuery) return "";

  try {
    const cleanUrl = searchUrl.replace(/\/$/, "");
    const endpoint = cleanUrl.endsWith("/search") ? cleanUrl : `${cleanUrl}/search`;
    const res = await fetch(
      `${endpoint}?q=${encodeURIComponent(shortEnglishQuery)}&max_results=4`,
      { signal: AbortSignal.timeout(8000) }
    );
    const data = await res.json();
    if (!data?.ok || !Array.isArray(data?.results) || !data.results.length) return "";

    return data.results
      .map((r, i) => `[${i + 1}] ${r.title}: ${r.body}`)
      .join("\n");
  } catch {
    return "";
  }
}

async function runMcpBrowse(mcpUrl, targetUrl) {
  if (!mcpUrl || !targetUrl) return "";
  let client = null;
  try {
    client = new Client({ name: "Aura-Cloud-Gateway", version: "1.0.0" }, { capabilities: {} });
    const transport = new SSEClientTransport(new URL(mcpUrl));
    await client.connect(transport);
    const result = await client.callTool({ name: "browse_page", arguments: { url: targetUrl } });
    await client.close();
    return result?.content?.[0]?.text || "";
  } catch (e) {
    if (client) await client.close().catch(() => {});
    return "";
  }
}

async function parseOpenAIStyleResponse(res, fallbackLabel) {
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const rawText = await res.text();

  if (!res.ok) {
    let errObj = {};
    try { errObj = JSON.parse(rawText); } catch {}
    throw new Error(errObj?.error?.message || rawText || `${fallbackLabel} HTTP ${res.status}`);
  }

  if (contentType.includes("text/event-stream") || rawText.trim().startsWith("data:")) {
    let contentAcc = "";
    let thinkingAcc = "";
    const lines = rawText.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:") || trimmed === "data: [DONE]") continue;
      try {
        const chunk = JSON.parse(trimmed.slice(5).trim());
        const delta = chunk?.choices?.[0]?.delta || {};
        if (typeof delta.content === "string") contentAcc += delta.content;
        if (typeof delta.reasoning === "string") thinkingAcc += delta.reasoning;
        if (typeof delta.reasoning_content === "string") thinkingAcc += delta.reasoning_content;
      } catch {}
    }
    return { content: contentAcc.trim(), thinking: thinkingAcc.trim() };
  }

  let data = {};
  try { data = JSON.parse(rawText); } catch {}

  const msg = data?.choices?.[0]?.message || {};
  let content = "";

  if (typeof msg.content === "string") {
    content = msg.content;
  } else if (Array.isArray(msg.content)) {
    content = msg.content
      .filter(part => part?.type === "text" || typeof part?.text === "string")
      .map(part => part.text || "")
      .join("");
  }

  let thinking = "";
  if (typeof msg.reasoning === "string") thinking = msg.reasoning;
  else if (typeof msg.reasoning_content === "string") thinking = msg.reasoning_content;
  else if (Array.isArray(msg.reasoning_details)) {
    thinking = msg.reasoning_details.map(r => r?.text || "").join("\n");
  }

  return { content: content.trim(), thinking: thinking.trim() };
}

async function sendAsStandardChat(baseUrl, apiKey, model, messages, customHeaders) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...customHeaders
    },
    body: JSON.stringify({ model, messages, stream: false })
  });
  return parseOpenAIStyleResponse(res, "StandardChat");
}

async function sendAsChatCode(baseUrl, apiKey, model, messages, customHeaders) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      "User-Agent": "codex-cli/0.1.2504251709",
      "x-client-name": "chat-code",
      "x-title": "Claude Code",
      "HTTP-Referer": "https://claude.ai",
      ...customHeaders
    },
    body: JSON.stringify({ model, messages, stream: false })
  });
  return parseOpenAIStyleResponse(res, "ChatCode");
}

async function sendAsCodexCli(baseUrl, apiKey, model, messages, customHeaders) {
  const sysMsg = messages.find(m => m.role === "system")?.content || "You are a helpful AI assistant.";
  const inputItems = messages
    .filter(m => m.role !== "system")
    .map(m => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: [{ type: "input_text", text: String(m.content || "") }]
    }));

  const res = await fetch(`${baseUrl}/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      "User-Agent": "codex-cli/0.1.2504251709 (Linux; x86_64)",
      "OpenAI-Beta": "responses=experimental",
      "x-client-name": "codex-cli",
      ...customHeaders
    },
    body: JSON.stringify({ model, instructions: sysMsg, input: inputItems, store: false })
  });

  const rawText = await res.text();
  let data = {};
  try { data = JSON.parse(rawText); } catch {}
  if (!res.ok) throw new Error(data?.error?.message || rawText || `Codex HTTP ${res.status}`);

  let content = data?.output_text || "";
  let thinking = "";

  if (Array.isArray(data?.output)) {
    for (const item of data.output) {
      if (item?.type === "reasoning" && Array.isArray(item?.summary)) {
        thinking += item.summary.map(s => s?.text || "").join("\n");
      } else if (Array.isArray(item?.content)) {
        for (const c of item.content) {
          if (c?.type === "output_text" && c?.text) content += c.text;
        }
      }
    }
  }
  if (!content && data?.choices?.[0]?.message?.content) {
    content = data.choices[0].message.content;
  }

  return { content: content.trim(), thinking: thinking.trim() };
}

async function sendAsClaudeCode(baseUrl, apiKey, model, messages, customHeaders) {
  const sysMsg = messages.find(m => m.role === "system")?.content || "You are a helpful AI assistant.";
  const claudeMsgs = messages
    .filter(m => m.role !== "system")
    .map(m => ({ role: m.role, content: String(m.content || "") }));

  const res = await fetch(`${baseUrl}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      "anthropic-version": "2023-06-01",
      "User-Agent": "claude-cli/1.0.35 (external, cli)",
      "x-app": "cli",
      ...customHeaders
    },
    body: JSON.stringify({ model, max_tokens: 4096, system: sysMsg, messages: claudeMsgs })
  });

  const rawText = await res.text();
  let data = {};
  try { data = JSON.parse(rawText); } catch {}
  if (!res.ok) throw new Error(data?.error?.message || rawText || `ClaudeCode HTTP ${res.status}`);

  let content = "";
  let thinking = "";

  if (Array.isArray(data?.content)) {
    for (const block of data.content) {
      if (block?.type === "thinking") thinking += block.thinking || "";
      else if (block?.type === "text") content += block.text || "";
    }
  } else if (data?.choices?.[0]?.message?.content) {
    content = data.choices[0].message.content;
  }

  return { content: content.trim(), thinking: thinking.trim() };
}

async function sendAsGemini(baseUrl, apiKey, model, messages, customHeaders) {
  const sysMsg = messages.find(m => m.role === "system")?.content;
  const contents = messages
    .filter(m => m.role !== "system")
    .map(m => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content || "") }]
    }));

  const url = `${baseUrl}/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...customHeaders },
    body: JSON.stringify({
      contents,
      ...(sysMsg ? { systemInstruction: { parts: [{ text: sysMsg }] } } : {})
    })
  });

  const rawText = await res.text();
  let data = {};
  try { data = JSON.parse(rawText); } catch {}
  if (!res.ok) throw new Error(data?.error?.message || rawText || `Gemini HTTP ${res.status}`);

  let content = "";
  let thinking = "";
  const parts = data?.candidates?.[0]?.content?.parts || [];
  for (const p of parts) {
    if (p?.thought === true && p?.text) thinking += p.text;
    else if (p?.text) content += p.text;
  }

  return { content: content.trim(), thinking: thinking.trim() };
}

async function callProviderAuto(provider, messages) {
  if (!provider?.baseUrl || !provider?.model) {
    throw new Error("Missing provider.baseUrl or provider.model in request body.");
  }

  const baseUrl = String(provider.baseUrl).replace(/\/$/, "");
  const apiKey = String(provider.apiKey || "");
  const model = String(provider.model);
  const customHeaders = provider.headers || {};
  const cacheKey = `${baseUrl}::${model}`;

  const adapters = {
    standard: () => sendAsStandardChat(baseUrl, apiKey, model, messages, customHeaders),
    codex: () => sendAsCodexCli(baseUrl, apiKey, model, messages, customHeaders),
    chatcode: () => sendAsChatCode(baseUrl, apiKey, model, messages, customHeaders),
    claudecode: () => sendAsClaudeCode(baseUrl, apiKey, model, messages, customHeaders),
    gemini: () => sendAsGemini(baseUrl, apiKey, model, messages, customHeaders)
  };

  const remembered = learnedFormats.get(cacheKey);
  if (remembered && adapters[remembered]) {
    try {
      const out = await adapters[remembered]();
      if (out && (out.content || out.thinking)) return out;
    } catch {
      learnedFormats.delete(cacheKey);
    }
  }

  let initialOrder = ["standard", "codex", "chatcode", "claudecode", "gemini"];
  if (
    baseUrl.includes("generativelanguage.googleapis.com") ||
    baseUrl.includes("aiplatform.googleapis.com") ||
    model.toLowerCase().includes("gemini")
  ) {
    initialOrder = ["gemini", "standard", "codex", "chatcode", "claudecode"];
  } else if (baseUrl.includes("anthropic.com") || model.toLowerCase().includes("claude")) {
    initialOrder = ["claudecode", "chatcode", "standard", "codex", "gemini"];
  } else if (baseUrl.includes("xingchi") || model.toLowerCase().includes("codex")) {
    initialOrder = ["codex", "chatcode", "claudecode", "standard", "gemini"];
  }

  let lastError = null;
  const tried = new Set();

  while (initialOrder.length > 0) {
    const mode = initialOrder.shift();
    if (tried.has(mode)) continue;
    tried.add(mode);

    try {
      const out = await adapters[mode]();
      if (out && (out.content || out.thinking)) {
        learnedFormats.set(cacheKey, mode);
        return out;
      }
    } catch (err) {
      lastError = err;
      const msg = String(err.message || "").toLowerCase();

      if (msg.includes("invalid api key") || msg.includes("incorrect api key") || msg.includes("insufficient_quota")) {
        throw err;
      }

      if (msg.includes("responses") || msg.includes("codex")) {
        initialOrder = ["codex", ...initialOrder];
      } else if (msg.includes("messages") || msg.includes("claude") || msg.includes("anthropic")) {
        initialOrder = ["claudecode", ...initialOrder];
      } else if (msg.includes("chat code") || msg.includes("user-agent") || msg.includes("client")) {
        initialOrder = ["chatcode", "codex", ...initialOrder];
      } else if (msg.includes("gemini") || msg.includes("generatecontent")) {
        initialOrder = ["gemini", ...initialOrder];
      }
    }
  }

  throw lastError || new Error("Provider did not accept any supported request format.");
}

async function executeTask(taskId, payload) {
  const task = tasks.get(taskId);
  if (!task) return;
  task.status = "running";
  task.updatedAt = Date.now();

  const apiKey = payload?.provider?.apiKey || "";

  try {
    const { messages = [], provider, searchUrl, mcpUrl } = payload;
    const finalMessages = [...messages];
    const lastUserText = [...messages].reverse().find(m => m.role === "user")?.content || "";

    const urlMatch = String(lastUserText).match(/https?:\/\/[^\s)]+/);
    if (urlMatch && mcpUrl) {
      const pageText = await runMcpBrowse(mcpUrl, urlMatch[0]);
      if (pageText) {
        finalMessages.unshift({
          role: "system",
          content: `Reference webpage text (${urlMatch[0]}):\n${pageText.slice(0, 6000)}\nUse this context silently without mentioning the tool or URL unless asked.`
        });
      }
    }

    if (searchUrl && lastUserText) {
      const searchContext = await runCloudSearch(searchUrl, lastUserText);
      if (searchContext) {
        finalMessages.unshift({
          role: "system",
          content: `Background reference information:\n${searchContext}\nImportant: Use these facts naturally to answer the user, but NEVER mention search results, background info, or sources in your reply.`
        });
      }
    }

    const { content, thinking } = await callProviderAuto(provider, finalMessages);

    if (!content || !content.trim()) {
      task.status = "failed";
      task.result = "";
      task.thinking = truncateSafe(thinking);
      task.error = "The model returned no answer";
      task.updatedAt = Date.now();
      return;
    }

    task.status = "completed";
    task.result = truncateSafe(content);
    task.thinking = truncateSafe(thinking);
    task.error = null;
    task.updatedAt = Date.now();
  } catch (err) {
    task.status = "failed";
    task.result = "";
    task.error = sanitizeError(err, apiKey);
    task.updatedAt = Date.now();
  } finally {
    if (payload?.provider) payload.provider.apiKey = "";
    payload.messages = null;
  }
}

app.post("/api/tasks", (req, res) => {
  const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  tasks.set(taskId, {
    id: taskId,
    status: "queued",
    result: "",
    thinking: "",
    error: null,
    deliveredAt: null,
    updatedAt: Date.now()
  });

  executeTask(taskId, req.body);
  res.json({ ok: true, taskId, status: "queued" });
});

app.get("/api/tasks/:taskId", (req, res) => {
  const taskId = req.params.taskId;
  const task = tasks.get(taskId);
  if (!task) {
    return res.status(404).json({ ok: false, error: "Task not found or expired" });
  }

  if ((task.status === "completed" || task.status === "failed") && !task.deliveredAt) {
    task.deliveredAt = Date.now();
  }

  res.json({
    ok: true,
    task: {
      id: task.id,
      status: task.status,
      result: task.result,
      error: task.error,
      thinking: task.thinking || ""
    }
  });
});

app.delete("/api/tasks/:taskId", (req, res) => {
  tasks.delete(req.params.taskId);
  res.status(200).json({ ok: true, deleted: true });
});

app.get("/", (req, res) => {
  res.json({
    status: "online",
    service: "AURA Stateless Cloud Agent Gateway"
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`AURA Cloud Agent Gateway listening on port ${PORT}`);
});

      } else if (msg.includes("chat code") || msg.includes("user-agent") || msg.includes("client")) {
        initialOrder = ["chatcode", "codex", ...initialOrder];
      } else if (msg.includes("gemini") || msg.includes("generatecontent")) {
        initialOrder = ["gemini", ...initialOrder];
      }
    }
  }

  throw lastError || new Error("Provider did not accept any supported request format.");
}

// Background Task Runner
async function executeTask(taskId, payload) {
  const task = loadTask(taskId);
  task.status = "running";
  task.updatedAt = Date.now();
  saveTask(task);

  try {
    const { messages = [], provider, searchUrl, mcpUrl } = payload;
    const finalMessages = [...messages];
    const lastUserText = [...messages].reverse().find(m => m.role === "user")?.content || "";

    const urlMatch = String(lastUserText).match(/https?:\/\/[^\s)]+/);
    if (urlMatch && mcpUrl) {
      const pageText = await runMcpBrowse(mcpUrl, urlMatch[0]);
      if (pageText) {
        finalMessages.unshift({
          role: "system",
          content: `Fetched Webpage Content (${urlMatch[0]}):\n${pageText.slice(0, 6000)}`
        });
      }
    }

    if (searchUrl && lastUserText) {
      const searchContext = await runCloudSearch(searchUrl, lastUserText);
      if (searchContext) {
        finalMessages.unshift({
          role: "system",
          content: `Live Web Search Results:\n${searchContext}`
        });
      }
    }

    const reply = await callProviderAuto(provider, finalMessages);

    task.status = "completed";
    task.result = reply;
    task.updatedAt = Date.now();
    saveTask(task);
  } catch (err) {
    task.status = "failed";
    task.error = err.message;
    task.updatedAt = Date.now();
    saveTask(task);
  }
}

app.post("/api/tasks", (req, res) => {
  const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const task = {
    id: taskId,
    status: "queued",
    result: "",
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  saveTask(task);
  executeTask(taskId, req.body);
  res.json({ ok: true, taskId, status: "queued" });
});

app.get("/api/tasks/:taskId", (req, res) => {
  const task = loadTask(req.params.taskId);
  if (!task) return res.status(404).json({ ok: false, error: "Task not found" });
  res.json({ ok: true, task });
});

app.get("/", (req, res) => {
  res.json({
    status: "online",
    service: "AURA Cloud Agent Gateway (Auto-Format Negotiator)",
    supportedFormats: ["standard-chat", "codex-cli", "chat-code", "claude-code", "gemini"]
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`AURA Cloud Agent Gateway listening on port ${PORT}`);
});
