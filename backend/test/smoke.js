// End-to-end server test. Starts the real server plus a local stand-in for the Anthropic endpoint
// (it tests our parsing and error handling; it does NOT verify a real API key).
const { spawn } = require("child_process"), http = require("http"), assert = require("assert"), os = require("os"), path = require("path");
const { io } = require("socket.io-client");
const PORT = 5600, MOCK = 5601, URL = `http://localhost:${PORT}`, DATA = path.join(os.tmpdir(), `mm-${Date.now()}.json`);
let mode = "ok", flaked = false;
const reply = JSON.stringify({ summary: "Team agreed to ship Friday.", keyPoints: ["Beta date"], decisions: ["Ship Friday"], actionItems: [{ task: "Fix login bug", owner: "Sam", due: "tomorrow" }] });
const mock = http.createServer((req, res) => {
  req.resume(); res.setHeader("content-type", "application/json");
  if (mode === "flaky" && !flaked) { flaked = true; return res.writeHead(503).end(JSON.stringify({ error: { message: "high demand" } })); }
  if (mode === "fail") return res.writeHead(400).end(JSON.stringify({ error: { message: "overloaded" } }));
  const text = "Here you go:\n```json\n" + reply + "\n```"; // each provider wraps the text differently
  res.end(JSON.stringify(req.headers["x-goog-api-key"] ? { candidates: [{ content: { parts: [{ text }] } }] } : req.headers.authorization ? { choices: [{ message: { content: text } }] } : { content: [{ type: "text", text }] }));
});
const start = (keyVar = "GEMINI_API_KEY", port = PORT, data = DATA) => new Promise((r) => {
  const p = spawn("node", ["index.js"], { cwd: path.join(__dirname, ".."), stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, GEMINI_API_KEY: "", GROQ_API_KEY: "", ANTHROPIC_API_KEY: "", AI_PROVIDER: "", PORT: port, DATA_FILE: data, [keyVar]: "test", AI_API_URL: `http://localhost:${MOCK}` } });
  p.stdout.on("data", (d) => /server on/.test(d) && r(p));
});
const emit = (s, ev, d) => new Promise((r) => s.emit(ev, d, r));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (p, o) => { const r = await fetch(URL + p, o); return { status: r.status, body: r.headers.get("content-type")?.includes("json") ? await r.json() : await r.text() }; };
const ok = (m) => console.log("PASS", m);

(async () => {
  mock.listen(MOCK);
  let srv = await start();
  const [A, B, C] = [io(URL), io(URL), io(URL)];
  assert((await emit(C, "join-room", { roomId: "nope", name: "X", create: false })).error); ok("joining an unknown room is rejected");
  const a = await emit(A, "join-room", { roomId: "r1", name: "Riya", create: true });
  const b = await emit(B, "join-room", { roomId: "r1", name: "Sam", create: false });
  assert.equal(a.hostId, a.id); assert.equal(b.peers.length, 1); ok("create, join, host assigned");
  const msg = new Promise((r) => A.once("chat", r)); B.emit("chat", "hello"); assert.equal((await msg).text, "hello"); ok("chat is delivered");
  A.emit("transcript", "We decided to ship on Friday."); B.emit("transcript", "I will fix the login bug tomorrow."); await wait(200);
  const c = await emit(C, "join-room", { roomId: "r1", name: "Late", create: false });
  assert.equal(c.transcript.length, 2); assert.equal(c.chat.length, 1); ok("late joiner receives transcript and chat history");
  const n = (await emit(B, "summarize")).notes;
  assert.equal(n.source, "gemini"); assert.equal(n.actionItems[0].owner, "Sam"); assert.equal(n.decisions[0], "Ship Friday"); ok("AI notes parsed from fenced JSON");
  mode = "fail";
  const n2 = (await emit(B, "summarize")).notes;
  assert.equal(n2.source, "basic"); assert(/overloaded/.test(n2.warning)); assert(n2.actionItems.length); ok("AI failure falls back with a visible warning");
  mode = "flaky";
  assert.equal((await emit(B, "summarize")).notes.source, "gemini"); ok("temporary 503 is retried and succeeds");
  mode = "ok";
  const hist = await get("/api/meetings"); assert.equal(hist.body.length, 1); const id = hist.body[0].id;
  assert((await get(`/api/meetings/${id}/export.md`)).body.includes("## Action items")); ok("history list and markdown export");
  B.emit("end-meeting"); await wait(200);
  assert.equal((await get(`/api/meetings/${id}`)).body.endedAt, null); ok("non-host cannot end the meeting");
  const ended = new Promise((r) => B.once("meeting-ended", r)); A.emit("end-meeting"); await ended;
  assert((await get(`/api/meetings/${id}`)).body.endedAt); ok("host ends the meeting for everyone");
  await wait(500); srv.kill("SIGTERM"); await wait(300); srv = await start();
  const after = (await get(`/api/meetings/${id}`)).body;
  assert.equal(after.transcript.length, 2); assert(after.notes); ok("meetings survive a server restart");
  assert.equal((await get(`/api/meetings/${id}/summarize`, { method: "POST" })).body.notes.source, "gemini"); ok("notes can be generated for a past meeting");
  assert.equal((await get("/api/meetings/missing")).status, 404); ok("unknown meeting returns 404");
  for (const [k, src] of [["GROQ_API_KEY", "groq"], ["ANTHROPIC_API_KEY", "claude"], ["NO_KEY", "basic"]]) {
    const p = await start(k, 5610, DATA + k), s1 = io("http://localhost:5610");
    await emit(s1, "join-room", { roomId: "x", name: "Z", create: true }); s1.emit("transcript", "We decided to ship."); await wait(100);
    const notes = (await emit(s1, "summarize")).notes; assert.equal(notes.source, src);
    if (src === "basic") assert(/GEMINI_API_KEY/.test(notes.warning));
    ok(`${src}: response handled`); s1.close(); p.kill();
  }
  console.log("\nAll checks passed."); srv.kill(); process.exit(0);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
