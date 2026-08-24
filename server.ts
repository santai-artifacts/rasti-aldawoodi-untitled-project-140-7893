import { Hono } from "hono";
import Anthropic from "@anthropic-ai/sdk";
import Database from "bun:sqlite";
import { mkdirSync } from "fs";
import { dirname } from "path";

// --- Database: persist conversations across restarts -----------------------
const dbPath = process.env.DATABASE_URL || "./data/app.db";
try { mkdirSync(dirname(dbPath), { recursive: true }); } catch {}
const db = new Database(dbPath);
db.exec(`
  CREATE TABLE IF NOT EXISTS conversations (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL DEFAULT 'New chat',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    role            TEXT NOT NULL,
    content         TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id)
  );
`);

// --- AI broker (credential injected server-side) ---------------------------
const ai = new Anthropic({
  baseURL: process.env.SANTAI_AI_BASE_URL,
  apiKey: process.env.SANTAI_AI_TOKEN,
});
const MODEL = "anthropic-claude-bedrock4.5-haiku";
const SYSTEM_PROMPT =
  "You are a friendly, sharp assistant. Be concise and genuinely helpful. " +
  "Use plain language, add a light touch of warmth, and format with short " +
  "paragraphs or bullet points when it helps readability.";

const app = new Hono();
const now = () => Date.now();
const uid = () => crypto.randomUUID();

// List conversations (most recent first)
app.get("/api/conversations", (c) => {
  const rows = db
    .query("SELECT id, title, created_at FROM conversations ORDER BY created_at DESC")
    .all();
  return c.json(rows);
});

// Fetch one conversation's messages
app.get("/api/conversations/:id", (c) => {
  const id = c.req.param("id");
  const convo = db.query("SELECT id, title FROM conversations WHERE id = ?").get(id);
  if (!convo) return c.json({ error: "Not found" }, 404);
  const msgs = db
    .query("SELECT role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY id ASC")
    .all(id);
  return c.json({ ...convo, messages: msgs });
});

// Delete a conversation
app.delete("/api/conversations/:id", (c) => {
  const id = c.req.param("id");
  db.run("DELETE FROM messages WHERE conversation_id = ?", [id]);
  db.run("DELETE FROM conversations WHERE id = ?", [id]);
  return c.json({ ok: true });
});

// Send a message -> get assistant reply
app.post("/api/chat", async (c) => {
  const body = await c.req.json().catch(() => null);
  const text = (body?.message ?? "").toString().trim();
  let conversationId = body?.conversationId as string | undefined;

  if (!text) return c.json({ error: "Message is required." }, 400);

  // Create conversation if needed, titled from the first message.
  if (!conversationId || !db.query("SELECT 1 FROM conversations WHERE id = ?").get(conversationId)) {
    conversationId = uid();
    const title = text.length > 48 ? text.slice(0, 48) + "…" : text;
    db.run("INSERT INTO conversations (id, title, created_at) VALUES (?, ?, ?)", [
      conversationId,
      title,
      now(),
    ]);
  }

  // Persist the user's message.
  db.run("INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)", [
    conversationId,
    "user",
    text,
    now(),
  ]);

  // Build history for the model.
  const history = db
    .query("SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id ASC")
    .all(conversationId) as { role: string; content: string }[];

  let reply: string;
  try {
    const msg = await ai.messages.create({
      model: MODEL,
      max_tokens: 2048,
      system: SYSTEM_PROMPT,
      messages: history.map((m) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: m.content,
      })),
    });
    reply = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim();
    if (!reply) reply = "(No response.)";
  } catch (err) {
    console.error("AI call failed:", err);
    return c.json(
      { error: "The AI service is unavailable right now. Please try again.", conversationId },
      502
    );
  }

  // Persist the assistant reply.
  db.run("INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)", [
    conversationId,
    "assistant",
    reply,
    now(),
  ]);

  return c.json({ conversationId, reply });
});

// --- Static files ----------------------------------------------------------
const publicDir = `${import.meta.dir}/public`;
app.get("/", () => new Response(Bun.file(`${publicDir}/index.html`)));
app.get("*", (c) => {
  const { pathname } = new URL(c.req.url);
  const file = Bun.file(`${publicDir}${pathname}`);
  return new Response(file);
});

export default { port: process.env.PORT || 3000, fetch: app.fetch };
