// MeetMind server: WebRTC signaling, rooms, chat, live transcript, saved meetings and AI notes.
// Audio/video never touch this server; browsers connect peer-to-peer.
try { require("dotenv").config(); } catch {} // optional: loads backend/.env
const express = require("express");
const http = require("http");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 5000;
const ORIGIN = process.env.CLIENT_ORIGIN || "*";
const MAX_USERS = 6;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "meetings.json");

// ---------- persistence (JSON file, written atomically) ----------
let meetings = {};
try { meetings = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); } catch {}
let timer;
function flush() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE + ".tmp", JSON.stringify(meetings));
    fs.renameSync(DATA_FILE + ".tmp", DATA_FILE);
  } catch (e) { console.error("Could not save meetings:", e.message); }
}
const save = () => { clearTimeout(timer); timer = setTimeout(flush, 300); };
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { flush(); process.exit(0); });

// ---------- AI notes ----------
const list = (x) => (Array.isArray(x) ? x.map(String).filter(Boolean) : []);
function normalize(n, source, warning) {
  const items = Array.isArray(n.actionItems) ? n.actionItems : [];
  return {
    summary: String(n.summary || ""), keyPoints: list(n.keyPoints), decisions: list(n.decisions),
    actionItems: items.map((a) => ({ task: String(a?.task ?? a), owner: String(a?.owner || ""), due: String(a?.due || "") })).filter((a) => a.task),
    source, warning, generatedAt: Date.now(),
  };
}

// Rule-based fallback so the feature never fully fails.
function basicNotes(transcript, warning) {
  const tasky = /\b(will|should|need to|needs to|must|todo|deadline|follow up|remind|by (mon|tues|wednes|thurs|fri)day|tomorrow|next week)\b/i;
  const decided = /\b(decided|agreed|approved|final|let's go with|confirmed)\b/i;
  const people = [...new Set(transcript.map((t) => t.name))];
  const top = [...transcript].sort((a, b) => b.text.length - a.text.length).slice(0, 4).sort((a, b) => a.ts - b.ts);
  return normalize({
    summary: `${people.join(", ")} spoke across ${transcript.length} transcript lines.`,
    keyPoints: top.map((t) => `${t.name}: ${t.text}`),
    decisions: transcript.filter((t) => decided.test(t.text)).map((t) => t.text).slice(0, 6),
    actionItems: transcript.filter((t) => tasky.test(t.text)).slice(0, 8).map((t) => ({ task: t.text, owner: t.name })),
  }, "basic", warning);
}

const SYSTEM = "You turn meeting transcripts into structured notes. Use only what was said. Never invent owners, dates or decisions. Reply with ONLY valid JSON.";
// Free options: Gemini (Google AI Studio key) or Groq. Claude also works. First key found wins unless AI_PROVIDER is set.
const provider = () => process.env.AI_PROVIDER || (process.env.GEMINI_API_KEY ? "gemini" : process.env.GROQ_API_KEY ? "groq" : process.env.ANTHROPIC_API_KEY ? "claude" : "");
const PROVIDERS = {
  gemini: (prompt, model) => ({
    url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    headers: { "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: { systemInstruction: { parts: [{ text: SYSTEM }] }, contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json", maxOutputTokens: 4096 } },
    read: (d) => (d.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join(""),
  }),
  groq: (prompt) => ({
    url: "https://api.groq.com/openai/v1/chat/completions",
    headers: { authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: { model: process.env.GROQ_MODEL || "llama-3.3-70b-versatile", temperature: 0.2, response_format: { type: "json_object" }, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }] },
    read: (d) => d.choices?.[0]?.message?.content || "",
  }),
  claude: (prompt) => ({
    url: "https://api.anthropic.com/v1/messages",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: { model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5", max_tokens: 1500, system: SYSTEM, messages: [{ role: "user", content: prompt }] },
    read: (d) => (d.content || []).map((b) => b.text || "").join(""),
  }),
};

async function aiNotes(transcript, name, model) {
  const text = transcript.map((t) => `[${new Date(t.ts).toISOString().slice(11, 16)}] ${t.name}: ${t.text}`).join("\n").slice(-30000);
  const p = PROVIDERS[name](`JSON schema: {"summary": string, "keyPoints": string[], "decisions": string[], "actionItems": [{"task": string, "owner": string, "due": string}]}. Use "" for an unknown owner or due date.\n\nTranscript:\n${text}`, model);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 45000);
  try {
    let r, data;
    for (let i = 0; i < 3; i++) { // retry temporary overload (429 / 5xx) with a short wait
      r = await fetch(process.env.AI_API_URL || p.url, { method: "POST", signal: ctrl.signal, headers: { "content-type": "application/json", ...p.headers }, body: JSON.stringify(p.body) });
      data = await r.json().catch(() => ({}));
      if (![429, 500, 502, 503, 504].includes(r.status) || i === 2) break;
      await new Promise((done) => setTimeout(done, 1500 * (i + 1)));
    }
    if (r.status === 429) throw new Error("free-tier rate limit reached, wait a minute and try again");
    if (!r.ok) throw new Error(data.error?.message || `API returned HTTP ${r.status}`);
    const json = p.read(data).match(/\{[\s\S]*\}/);
    if (!json) throw new Error("the AI reply was not valid JSON");
    return normalize(JSON.parse(json[0]), name);
  } finally { clearTimeout(t); }
}

async function summarize(transcript) {
  if (!transcript.length) throw new Error("Nothing to summarize yet. Turn on captions and talk first.");
  const first = provider();
  if (!first) return basicNotes(transcript, "No AI key is set on the server (GEMINI_API_KEY or GROQ_API_KEY), so this is a basic rule-based summary.");
  // Try the main model, then a backup Gemini model, then Groq if you also set a Groq key.
  const attempts = [];
  if (first === "gemini") {
    for (const m of [process.env.GEMINI_MODEL || "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]) if (!attempts.some((x) => x[1] === m)) attempts.push(["gemini", m]);
  } else attempts.push([first]);
  if (process.env.GROQ_API_KEY && first !== "groq") attempts.push(["groq"]);
  let last;
  for (const [name, model] of attempts) {
    try { return await aiNotes(transcript, name, model); }
    catch (e) { last = e; console.error(`AI notes failed (${name}${model ? " " + model : ""}):`, e.message); }
  }
  return basicNotes(transcript, `AI summary failed (${last.name === "AbortError" ? "timed out" : last.message}). Showing a basic summary instead.`);
}

function toMarkdown(m) {
  const n = m.notes, mins = m.endedAt ? Math.max(1, Math.round((m.endedAt - m.startedAt) / 60000)) + " min" : "in progress";
  const L = (t, a) => (a?.length ? `\n## ${t}\n${a.map((x) => `- ${x}`).join("\n")}\n` : "");
  return `# Meeting ${m.roomId}\n\n- Date: ${new Date(m.startedAt).toLocaleString()}\n- Duration: ${mins}\n- Participants: ${m.participants.join(", ")}\n` +
    (n ? `\n## Summary\n${n.summary}\n${L("Key points", n.keyPoints)}${L("Decisions", n.decisions)}${L("Action items", n.actionItems.map((a) => `${a.owner ? a.owner + ": " : ""}${a.task}${a.due ? ` (due ${a.due})` : ""}`))}` : "\n_No notes generated yet._\n") +
    `\n## Transcript\n${m.transcript.map((t) => `**${t.name}** (${new Date(t.ts).toLocaleTimeString()}): ${t.text}`).join("\n\n") || "_No captions were recorded._"}\n`;
}

// ---------- REST API (meeting history) ----------
const app = express();
app.use(cors({ origin: ORIGIN }));
app.use(express.json());
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: ORIGIN, methods: ["GET", "POST"] } });
const rooms = new Map(); // roomId -> { meetingId, hostId, users: Map(socketId -> name) }

app.get("/", (_, res) => res.send("MeetMind server is running."));
app.get("/health", (_, res) => res.json({ ok: true, liveRooms: rooms.size, ai: provider() || "basic" }));
app.get("/api/meetings", (_, res) =>
  res.json(Object.values(meetings).sort((a, b) => b.startedAt - a.startedAt).slice(0, 50).map((m) => ({
    id: m.id, roomId: m.roomId, startedAt: m.startedAt, endedAt: m.endedAt, participants: m.participants, turns: m.transcript.length, hasNotes: !!m.notes,
  }))));
const find = (req, res) => meetings[req.params.id] || (res.status(404).json({ error: "Meeting not found." }), null);
app.get("/api/meetings/:id", (req, res) => { const m = find(req, res); if (m) res.json(m); });
app.get("/api/meetings/:id/export.md", (req, res) => {
  const m = find(req, res); if (!m) return;
  res.set({ "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": `attachment; filename="meetmind-${m.roomId}.md"` }).send(toMarkdown(m));
});
app.post("/api/meetings/:id/summarize", async (req, res) => {
  const m = find(req, res); if (!m) return;
  try { m.notes = await summarize(m.transcript); save(); res.json({ notes: m.notes }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- realtime ----------
function endMeeting(roomId, room) {
  meetings[room.meetingId].endedAt = Date.now();
  rooms.delete(roomId);
  save();
}

io.on("connection", (socket) => {
  socket.on("join-room", ({ roomId, name, create }, ack) => {
    roomId = String(roomId || "").trim().slice(0, 40);
    name = String(name || "Guest").trim().slice(0, 30) || "Guest";
    if (!roomId) return ack?.({ error: "Room code is required." });
    let room = rooms.get(roomId);
    if (!room && !create) return ack?.({ error: `No live meeting with code "${roomId}". Check the code or ask the host to start it.` });
    if (!room) {
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      meetings[id] = { id, roomId, startedAt: Date.now(), endedAt: null, participants: [], transcript: [], chat: [], notes: null };
      room = { meetingId: id, hostId: socket.id, users: new Map() };
      rooms.set(roomId, room);
    }
    if (room.users.size >= MAX_USERS) return ack?.({ error: `Room is full (max ${MAX_USERS}).` });

    const m = meetings[room.meetingId];
    const peers = [...room.users].map(([id, n]) => ({ id, name: n }));
    room.users.set(socket.id, name);
    if (!m.participants.includes(name)) m.participants.push(name);
    socket.data = { roomId, name };
    socket.join(roomId);
    save();
    ack?.({ id: socket.id, meetingId: m.id, hostId: room.hostId, peers, transcript: m.transcript, chat: m.chat, notes: m.notes });
    socket.to(roomId).emit("user-joined", { id: socket.id, name });
  });

  // Relay WebRTC offers/answers/ICE candidates to one specific peer.
  socket.on("signal", ({ to, data }) => io.to(to).emit("signal", { from: socket.id, data }));

  const live = () => { const room = rooms.get(socket.data?.roomId); return room && { room, m: meetings[room.meetingId] }; };

  socket.on("chat", (text) => {
    const s = live(); if (!s || !String(text).trim()) return;
    const msg = { id: socket.id, name: socket.data.name, text: String(text).slice(0, 1000), ts: Date.now() };
    s.m.chat.push(msg); save();
    io.to(socket.data.roomId).emit("chat", msg);
  });

  socket.on("transcript", (text) => {
    const s = live(); if (!s || !String(text).trim()) return;
    const seg = { name: socket.data.name, text: String(text).slice(0, 500), ts: Date.now() };
    s.m.transcript.push(seg); save();
    io.to(socket.data.roomId).emit("transcript", seg);
  });

  socket.on("summarize", async (_, ack) => {
    const s = live();
    try {
      if (!s) throw new Error("This meeting is no longer live.");
      s.m.notes = await summarize(s.m.transcript); save();
      ack?.({ notes: s.m.notes });
    } catch (e) { ack?.({ error: e.message }); }
  });

  socket.on("end-meeting", () => {
    const s = live(); if (!s || s.room.hostId !== socket.id) return;
    const { roomId } = socket.data;
    endMeeting(roomId, s.room);
    io.to(roomId).emit("meeting-ended", { meetingId: s.m.id });
  });

  socket.on("disconnect", () => {
    const { roomId } = socket.data || {};
    const room = rooms.get(roomId);
    if (!room || !room.users.delete(socket.id)) return;
    socket.to(roomId).emit("user-left", { id: socket.id });
    if (!room.users.size) return endMeeting(roomId, room);
    if (room.hostId === socket.id) {
      room.hostId = room.users.keys().next().value;
      io.to(roomId).emit("host-changed", { hostId: room.hostId });
    }
  });
});

server.listen(PORT, () => console.log(`MeetMind server on http://localhost:${PORT}`));
