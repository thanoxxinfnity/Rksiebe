import express from "express";
import cors from "cors";
import fs from "fs";
import path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";

const app = express();
app.use(cors());
app.use(express.json({ limit: "15mb" }));

const PORT = process.env.PORT || 8000;
const TASKS_DIR = path.join(process.cwd(), ".tasks");
if (!fs.existsSync(TASKS_DIR)) fs.mkdirSync(TASKS_DIR, { recursive: true });

const tasks = new Map();
const learnedFormats = new Map();

function saveTask(task) {
  tasks.set(task.id, task);
  try {
    fs.writeFileSync(path.join(TASKS_DIR, `${task.id}.json`), JSON.stringify(task));
  } catch {}
}

function loadTask(id) {
  if (tasks.has(id)) return tasks.get(id);
  const file = path.join(TASKS_DIR, `${id}.json`);
  if (fs.existsSync(file)) {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    tasks.set(id, data);
    return data;
  }
  return null;
}

// Cloud Web Search Helper
async function runCloudSearch(searchUrl, query) {
  if (!searchUrl || !query) return "";
  try {
    const cleanUrl = searchUrl.replace(/\/$/, "");
    const endpoint = cleanUrl.endsWith("/search") ? cleanUrl : `${cleanUrl}/search`;
    const res = await fetch(`${endpoint}?q=${encodeURIComponent(query.slice(0, 120))}&max_results=4`, {
      signal: AbortSignal.timeout(8000)
    });
    const data = await res.json();
    if (!data?.results?.length) return "";
    return data.results
      .map((r, i) => `[${i + 1}] ${r.title}: ${r.body || r.snippet} (${r.href || r.link})`)
      .join("\n");
  } catch {
    return "";
  }
}

// Cloud MCP Browser Tool Helper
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
    return `MCP Error: ${e.message}`;
  }
}

// 1. Codex CLI Format (/responses)
async function sendAsCodexCli(baseUrl, apiKey, model, messages, customHeaders) {
  const sysMsg = messages.find(m => m.role === "system")?.content || "You are Codex, an expert AI coding and reasoning assistant.";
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
    body: JSON.stringify({
      model,
      instructions: sysMsg,
      input: inputItems,
      store: false
    })
  });

  const rawText = await res.text();
  let data = {};
  try { data = JSON.parse(rawText); } catch {}
  if (!res.ok) throw new Error(data?.error?.message || rawText || `Codex HTTP ${res.status}`);

  if (data?.output_text) return data.output_text;
  if (Array.isArray(data?.output)) {
    for (const item of data.output) {
      if (item?.content?.[0]?.text) return item.content[0].text;
    }
  }
  return data?.choices?.[0]?.message?.content || "";
}

// 2. Chat Code / CLI Spoofed Chat Completions (/chat/completions)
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

  const rawText = await res.text();
  let data = {};
  try { data = JSON.parse(rawText); } catch {}
  if (!res.ok) throw new Error(data?.error?.message || rawText || `ChatCode HTTP ${res.status}`);
  return data?.choices?.[0]?.message?.content || "";
}

// 3. Claude Code Format (/messages)
async function sendAsClaudeCode(baseUrl, apiKey, model, messages, customHeaders) {
  const sysMsg = messages.find(m => m.role === "system")?.content || "You are Claude Code, Anthropic's official CLI agent.";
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
    body: JSON.stringify({
      model,
      max_tokens: 4096,
      system: sysMsg,
      messages: claudeMsgs
    })
  });

  const rawText = await res.text();
  let data = {};
  try { data = JSON.parse(rawText); } catch {}
  if (!res.ok) throw new Error(data?.error?.message || rawText || `ClaudeCode HTTP ${res.status}`);
  return data?.content?.[0]?.text || data?.choices?.[0]?.message?.content || "";
}

// 4. Standard OpenAI Chat Completions (/chat/completions)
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

  const rawText = await res.text();
  let data = {};
  try { data = JSON.parse(rawText); } catch {}
  if (!res.ok) throw new Error(data?.error?.message || rawText || `StandardChat HTTP ${res.status}`);
  return data?.choices?.[0]?.message?.content || "";
}

// 5. Gemini Native Format (:generateContent)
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
  return data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
}

// 100% Autonomous Format Auto-Negotiator
async function callProviderAuto(provider, messages) {
  const baseUrl = (provider?.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
  const apiKey = provider?.apiKey || "";
  const model = provider?.model || "gpt-4o-mini";
  const customHeaders = provider?.headers || {};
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
      if (out) return out;
    } catch {
      learnedFormats.delete(cacheKey);
    }
  }

  let initialOrder = ["standard", "codex", "chatcode", "claudecode", "gemini"];
  if (baseUrl.includes("generativelanguage.googleapis.com") || model.toLowerCase().includes("gemini")) {
    initialOrder = ["gemini", "standard", "codex", "chatcode", "claudecode"];
  } else if (baseUrl.includes("anthropic.com") || model.toLowerCase().includes("claude")) {
    initialOrder = ["claudecode", "chatcode", "standard", "codex", "gemini"];
  } else if (baseUrl.includes("xingchi") || model.toLowerCase().includes("codex") || model.toLowerCase().includes("gpt-6")) {
    initialOrder = ["codex", "chatcode", "claudecode", "standard", "gemini"];
  }

  let lastError = null;
  const tried = new Set();

  while (initialOrder.length > 0) {
    const mode = initialOrder.shift();
    if (tried.has(mode)) continue;
    tried.add(mode);

    try {
      const result = await adapters[mode]();
      if (result) {
        learnedFormats.set(cacheKey, mode);
        return result;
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
