import { useEffect, useState } from "react";
import { SERVER } from "./useRoom.js";

export async function api(path, opts) {
  let r;
  try { r = await fetch(SERVER + path, opts); } catch { throw new Error(`Can't reach the server at ${SERVER}. Is the backend running?`); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Request failed (${r.status})`);
  return d;
}
export const exportUrl = (id) => `${SERVER}/api/meetings/${id}/export.md`;
const when = (ts) => new Date(ts).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const mins = (m) => (m.endedAt ? `${Math.max(1, Math.round((m.endedAt - m.startedAt) / 60000))} min` : "live now");

export function NotesView({ notes }) {
  const L = (title, items) => items?.length > 0 && <><h4>{title}</h4><ul>{items.map((x, i) => <li key={i}>{x}</li>)}</ul></>;
  return (
    <article className="recap">
      {notes.warning && <p className="warn" role="status">{notes.warning}</p>}
      <h4>Summary</h4><p>{notes.summary || "No summary."}</p>
      {L("Key points", notes.keyPoints)}
      {L("Decisions", notes.decisions)}
      {notes.actionItems?.length > 0 && <><h4>Action items</h4>
        <ul>{notes.actionItems.map((a, i) => <li key={i}>{a.owner && <b>{a.owner}: </b>}{a.task}{a.due && <em> (due {a.due})</em>}</li>)}</ul></>}
      <small>{{ claude: "Written by Claude", gemini: "Written by Gemini", groq: "Written by Llama (Groq)" }[notes.source] || "Basic rule-based summary"}</small>
    </article>
  );
}

export function History({ onOpen }) {
  const [items, setItems] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => { api("/api/meetings").then(setItems).catch((e) => setErr(e.message)); }, []);
  return (
    <section className="history">
      <h2>Past meetings</h2>
      {err && <p className="hint">{err}</p>}
      {!items && !err && <p className="hint">Loading…</p>}
      {items?.length === 0 && <p className="hint">No meetings yet. Create one and its transcript and notes will be saved here.</p>}
      <ul>{(items || []).map((m) => (
        <li key={m.id}><button onClick={() => onOpen(m.id)}>
          <strong>{m.roomId}</strong>
          <span>{when(m.startedAt)} · {mins(m)}</span>
          <span>{m.participants.join(", ")} · {m.turns} caption lines{m.hasNotes ? " · notes ready" : ""}</span>
        </button></li>))}
      </ul>
    </section>
  );
}

export function Detail({ id, onBack }) {
  const [m, setM] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { api(`/api/meetings/${id}`).then(setM).catch((e) => setErr(e.message)); }, [id]);
  const generate = async () => {
    setBusy(true); setErr("");
    try { const { notes } = await api(`/api/meetings/${id}/summarize`, { method: "POST" }); setM((x) => ({ ...x, notes })); }
    catch (e) { setErr(e.message); }
    setBusy(false);
  };
  return (
    <main className="detail">
      <button className="ghost" onClick={onBack}>← Back</button>
      {err && <p className="err" role="alert">{err}</p>}
      {!m && !err && <p className="hint">Loading…</p>}
      {m && <>
        <h1>Meeting {m.roomId}</h1>
        <p className="lede">{when(m.startedAt)} · {mins(m)} · {m.participants.join(", ")}</p>
        <div className="actions">
          <button className="primary" disabled={busy || !m.transcript.length} onClick={generate}>{busy ? "Writing notes…" : m.notes ? "Regenerate notes" : "Generate notes"}</button>
          <a className="ghost dl" href={exportUrl(m.id)}>Download (.md)</a>
        </div>
        {m.notes && <NotesView notes={m.notes} />}
        <h2>Transcript</h2>
        {!m.transcript.length && <p className="hint">No captions were recorded in this meeting. Turn on Captions during a meeting to build a transcript.</p>}
        {m.transcript.map((t, i) => <p key={i} className="line"><b>{t.name}</b><time>{new Date(t.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time><br />{t.text}</p>)}
      </>}
    </main>
  );
}
