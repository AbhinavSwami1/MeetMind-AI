# MeetMind AI

A video meeting app that writes its own notes. People meet over peer-to-peer video, speak with live captions on, and get a structured summary (key points, decisions, action items) that is saved with the full transcript.

## Features
- Create or join meetings with a short code or invite link (up to 6 people per room)
- Peer-to-peer audio and video (WebRTC), mute, camera toggle, screen sharing
- Live chat and live captions with speaker names (Web Speech API, Chrome or Edge)
- AI meeting notes: summary, key points, decisions, action items with owner and due date (Gemini free tier, Groq, or Claude)
- Graceful AI fallback: if the API key is missing or the call fails, a rule-based summary is shown with a clear warning
- Participants panel with host badge and connection state; host can end the meeting for everyone; host passes on if the host leaves
- Meeting history: transcript, chat and notes are saved and reopened from the home page, notes can be generated later, and exported as Markdown

## Tech stack
React 18 + Vite, Node.js 18+, Express 5, Socket.IO 4, WebRTC, Web Speech API, Google Gemini API (free tier) with Groq and Anthropic as alternatives, JSON-file storage.

## Architecture
```
Browser A <--- WebRTC audio/video (peer to peer) ---> Browser B
    |                                                     |
    +------ Socket.IO (signaling, chat, transcript) ------+
                              |
                   Node/Express server  --->  AI API (notes)
                              |
                  backend/data/meetings.json
```
The server never sees audio or video. It introduces peers, relays chat and caption lines, stores meetings, and calls the AI provider. Each browser captions only its own microphone, so every line has the right speaker.

## Setup
Requires Node.js 18 or newer.
```bash
# Terminal 1: backend
cd backend
cp .env.example .env      # then edit it, see below
npm install
npm run dev

# Terminal 2: frontend
cd frontend
cp .env.example .env
npm install
npm run dev
```
Open http://localhost:5173. To test with two people, open the invite link in a second tab (captions work best one tab at a time, because both tabs share one microphone).

## Environment variables
| File | Variable | Purpose |
|---|---|---|
| backend/.env | `PORT` | Server port (default 5000; use 5001 if AirPlay uses 5000 on your Mac) |
| backend/.env | `CLIENT_ORIGIN` | Allowed frontend URL (default `*`) |
| backend/.env | `GEMINI_API_KEY` | **Free AI notes.** Get a key at https://aistudio.google.com/apikey |
| backend/.env | `GROQ_API_KEY` | Free alternative (https://console.groq.com/keys) |
| backend/.env | `ANTHROPIC_API_KEY` | Paid alternative (Claude) |
| backend/.env | `AI_PROVIDER`, `GEMINI_MODEL`, `GROQ_MODEL`, `ANTHROPIC_MODEL` | Optional overrides. Default Gemini model is `gemini-2.5-flash` |
| backend/.env | `DATA_FILE` | Where meetings are saved |
| frontend/.env | `VITE_SERVER_URL` | Backend URL, must match the backend port |
| frontend/.env | `VITE_TURN_URL`, `VITE_TURN_USERNAME`, `VITE_TURN_CREDENTIAL` | Optional TURN server for strict networks |

## Free AI key
Set only `GEMINI_API_KEY` (or `GROQ_API_KEY`). Free tiers have rate limits, and the models available to your key are shown in Google AI Studio. If notes fail with a model or rate-limit message, change `GEMINI_MODEL` or wait a minute. The app then shows a basic summary with the reason instead of breaking.

## Tests
`cd backend && npm test` starts the real server and checks rooms, host rules, chat, transcript, history, export, meeting end, persistence across restart, and AI parsing for each provider format plus failure handling (against a local stand-in for the API endpoint, so no real key is used).

## Known limitations
- Mesh WebRTC: fine for about 6 people, not large rooms (would need an SFU)
- Only a STUN server is configured, so some corporate or mobile networks need a TURN server
- Live captions need Chrome or Edge and an internet connection, and are tuned for English (India)
- Meetings are stored in a JSON file, so there is no login, and anyone with the server URL can read the history. Use a real database and authentication before deploying publicly
- If the server restarts during a meeting, people must rejoin
