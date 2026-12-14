# Sentinel

Sentinel is a private assistant for your own documents. You put files in a vault folder on your NAS, ask questions from your phone or computer, and get answers that cite the document and page they came from. The AI model runs on your laptop. Your documents never leave your network.

It can also search the web through your own search engine, set reminders, listen and talk, answer on Telegram, read scanned documents, and do things to your files (compress, merge, convert) inside a sandbox, with your approval before anything new runs.

## How it fits together

| Part | Runs on | Job |
| --- | --- | --- |
| Brain (`brain/`) | NAS, Docker | Watches the vault, indexes and searches documents, routes requests, serves the app, runs Telegram and reminders |
| Search (SearXNG) | NAS, Docker | Your own private web search. Not published outside Docker |
| Toolbox (`toolbox/`) | NAS, Docker | Skill Forge sandbox with no network, working on copies of files |
| Ollama | Laptop with an NVIDIA GPU | Chat model and embedding model |
| Voice (`voice/`) | Laptop | Whisper (listening) and Piper (speaking) |
| Web app | Phone or computer | Ask, documents, skills, reminders |
| Tailscale | Every device | Private network, nothing exposed to the internet |

When the laptop is asleep, the app still opens, keyword search still finds passages, reminders still fire, and files are queued for indexing until it wakes.

## Features

New in 4.0:

- **Inbox auto filing.** Drop anything into `vault/Inbox` (or upload it in the app, scan it, or send it to the Telegram bot). Sentinel reads it, renames it like `2026-12 British Gas bill.pdf` and moves it into a folder for its type, such as Bills, Insurance, IDs or Car. Every move is listed on the Overview tab with an Undo button. Added folders are never touched.
- **Morning digest.** Each morning (07:30 by default) a short summary of what's due in the next two weeks, IDs to renew, today's reminders, and what came in and was filed. Shown on the Overview tab and sent to Telegram if it's set up. Ask "what's due this week?" any time, or send /digest to the bot.
- **ID expiry watch.** Passports, OCI cards, visas, residence permits and driving licences get their own panel, flagged 6 months before they expire, with reminders set that far ahead.
- **Camera capture.** Scan on the Documents tab opens the phone camera. Take one or more pages, and they're saved as one PDF in the Inbox, read with OCR and filed. Photos and files sent to the Telegram bot go to the Inbox too.
- **Duplicate finder.** Files saved more than once, even under different names, are listed on the Documents tab so you can delete the extra vault copies.
- **Diagrams.** Ask for a diagram or flowchart and it's drawn in the app (Mermaid, bundled so it works offline). Click to see it full size.

New in 3.0:

- **Folders.** Add whole folders (Documents tab, Folders). Sentinel reads everything inside, keeps up with changes, and never changes or deletes files there.
- **More file types.** Excel, PowerPoint, OpenDocument, web pages, saved emails (.eml), RTF and EPUB, as well as PDF, Word, text and scans.
- **Overview tab.** Every document is sorted by type with a short summary, and renewal, expiry and due dates are picked out so you can turn them into reminders with one tap.
- **Smarter answers.** "Summarise the Admiral policy", "compare A.pdf and B.pdf", "what documents do I have about the house", and follow up questions that remember what you were talking about.
- **Laptop mode does more.** Web search (DuckDuckGo) and the Skill Forge now work on a Windows laptop without Docker, and Install Sentinel.cmd sets up autostart, phone access, the Forge tools and voice.

- **Documents.** PDF, Word, text, Markdown, CSV, JSON, and photos or scans (PNG, JPG, TIFF, WebP) via OCR. Indexed automatically when added, changed or deleted.
- **Answers with citations.** Hybrid search by meaning (sqlite-vec) and exact words (SQLite full text). Tap a citation to see the passage or open the file at that page.
- **Web.** Ask about news, weather or prices, or paste a link to have a page summarised. Uses your own SearXNG.
- **Reminders.** "Remind me to renew the car tax on Friday at 9am". Delivered in the app and on Telegram.
- **Voice.** Microphone in the app, voice notes on Telegram, and optional spoken answers.
- **Telegram.** Text and voice notes, only from chat IDs you allow.
- **Skill Forge.** "Compress the insurance PDF", "merge these two", "convert Boiler.docx to PDF". Built in skills run straight away; new skills Sentinel writes itself wait for your approval.

### How requests are routed

Clear cases are recognised without AI: `/web ...`, `/docs ...`, `/do ...`, "remind me ...", or a message containing a link. Anything else is classified by the local model into documents (the default), web, or forge.

### Privacy rules built into the code

- Web searches send only your question. Document text is never added to a search, and web pages are never added to the vault index.
- Web pages and search results are treated as untrusted data in prompts.
- Links to private or local addresses (your home network, Tailscale, localhost) are refused.
- The Skill Forge sandbox sits on a Docker network marked internal, so it has no route to the internet or your home network. It runs read only, with no Linux capabilities, limited memory and processes, and only sees copies of the files for each job.
- Every skill drafted, approved, rejected or run is written to the audit log (Skills tab).

## Laptop mode (no NAS, no Docker)

To run everything on one Windows laptop, keep the Sentinel folder anywhere (for example on the Desktop) and double click **Start Sentinel.cmd**. It installs Node.js if needed, installs the packages, starts Ollama and pulls the two models if they're missing, and opens http://localhost:8080. Documents go in the `vault` folder next to it, or add your own folders in the app. Settings are in `laptop.env`.

Then run **Install Sentinel.cmd** once (right click, Run as administrator). Each step asks first:

1. Autostart when you sign in, plus a "Sentinel app" shortcut on the desktop
2. Skill Forge tools through winget (Python, Ghostscript, qpdf, ImageMagick, Poppler, pandoc, Tesseract, optionally LibreOffice and FFmpeg)
3. Phone access over Tailscale: firewall rule, an app password, and an https address so the phone microphone works
4. Voice (Whisper and Piper)

**Stop Sentinel.cmd** stops it. In laptop mode web search uses DuckDuckGo (only your question is sent), and the Skill Forge toolbox runs on the laptop itself: it still never uses a shell, only works on copies and needs your approval for new skills, but unlike the Docker sandbox it isn't cut off from the network.

## Setup on a NAS

You need the laptop with Ollama, a NAS that runs Docker with SSH on, and Tailscale on the laptop, NAS and phone. The full step by step guide for non technical readers is the Sentinel setup guide; the short version is below.

### 1. Laptop

```
ollama pull llama3.1:8b
ollama pull nomic-embed-text
```

Set the Windows environment variable `OLLAMA_HOST` to `0.0.0.0`, restart Ollama, and allow the port from Tailscale only (PowerShell as administrator):

```
New-NetFirewallRule -DisplayName "Ollama Tailscale" -Direction Inbound -Protocol TCP -LocalPort 11434 -RemoteAddress 100.64.0.0/10 -Action Allow
```

Set the laptop never to sleep when plugged in. For voice, follow `voice/README.md`.

### 2. NAS

```
git clone https://github.com/itsimranmalik/Sentinel.git /volume1/docker/sentinel
cd /volume1/docker/sentinel
cp .env.example .env
id
openssl rand -hex 32
nano .env
```

Set at least `OLLAMA_URL`, `PUID`, `PGID` (from `id`) and `SEARXNG_SECRET` (from `openssl`). Then:

```
docker compose up -d --build
docker compose logs -f brain
```

You should see `Ollama online` and `Vault scan found N supported files`. The first build takes a while because the toolbox includes LibreOffice.

### 3. Phone

With Tailscale on, open `http://<NAS address>:8080` and add it to your home screen. For the microphone, notifications and offline start, run `tailscale serve --bg 8080` on the NAS once and use the `https://` address it prints.

### 4. Telegram (optional)

1. In Telegram, message BotFather, send `/newbot` and copy the token into `TELEGRAM_BOT_TOKEN`.
2. Run `docker compose up -d`, send `/start` to your bot, and it replies with your chat ID.
3. Put that ID in `TELEGRAM_ALLOWED_CHAT_IDS` and run `docker compose up -d` again.

Telegram messages pass through Telegram's servers. Keep private questions to the app.

## Skill Forge

Built in skills: Compress PDF, Merge PDFs, Office file to PDF, Images to PDF, Rotate PDF. Results are saved to `vault/Forge Outputs`, never over the original, and that folder isn't indexed.

When no skill fits, Sentinel drafts one from the curated toolbox (Ghostscript, qpdf, Poppler, ImageMagick, pandoc, FFmpeg, LibreOffice, Tesseract). If web search is on, it looks up how first and shows the pages it used. Each step is one program with a list of arguments, never a shell command, and paths come only from placeholders. The draft appears in chat and in the Skills tab with its exact commands. Nothing runs until you tap Approve; you can reject it or later disable any skill. The rules are checked in the brain and again inside the sandbox.

## Everyday use

- Add documents by copying them into `vault`, or put them in `vault/Inbox` to have them renamed and filed. Add documents and Scan in the app also go to the Inbox (`AUTO_FILE=false` keeps uploads in `vault/Uploads` instead).
- Morning digest time: `DIGEST_TIME=07:30`, or `off`. ID warning period: `ID_WARN_DAYS=180`.
- Scans and photos are read with OCR (`OCR_ENABLED`, `OCR_LANG`). Other languages need the matching tesseract language pack in `brain/Dockerfile`.
- Rescan vault forces a full check; it also runs every 30 minutes.
- Updating: `git pull`, then `docker compose up -d --build`.

## Troubleshooting

| What you see | Likely cause | Fix |
| --- | --- | --- |
| "Laptop offline" | Laptop asleep, Ollama closed, or OLLAMA_HOST not set | Wake the laptop, start Ollama, check the firewall rule |
| "Model missing" | A model wasn't pulled | Run the `ollama pull` commands |
| `SEARXNG_SECRET` error on start | Secret not set | Put the output of `openssl rand -hex 32` in `.env` |
| Web search offline | SearXNG still starting or blocked by search engines | `docker compose logs searxng`; try again in a minute |
| Microphone button missing | Voice not set up, or page isn't HTTPS | Set `VOICE_URL`; use the `tailscale serve` address |
| Sandbox shows network OPEN | The toolbox isn't on the internal network | Check `networks` in `docker-compose.yml` wasn't changed |
| A skill run failed | The tool rejected the file | Open the run in the Skills tab to see the last output |
| Container keeps restarting | Permission problem on `data` or `jobs` | Check PUID and PGID match `id` |
| Answers miss things | Threshold too strict | Raise `MAX_DISTANCE` to 0.7 |
| Answers are slow | Model too big for the GPU | `CHAT_MODEL=qwen2.5:7b` and pull it on the laptop |

Logs: `docker compose logs --tail 200 brain`. Health: `http://<NAS address>:8080/api/health`.

## Design decisions

- **Plain JavaScript app, no build step**, so the image stays small and the app is easy to change.
- **Mozilla's pdf.js for PDFs**, after pdf-parse failed on ordinary PDFs in testing.
- **Reminders use chrono for dates**, so they work even when the laptop is off.
- **Telegram via direct Bot API calls** with long polling: no extra library and no public webhook.
- **Wake word ("Hey Sentinel") is not included.** It needs an always listening device and a third party licence; the microphone button and Telegram voice notes cover the same need.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | /api/health | Status of every part |
| GET, POST | /api/documents | List, upload (multipart field `files`) |
| GET | /api/documents/:id/file | Open the original |
| POST | /api/documents/:id/reindex, /api/reindex | Re-read one, or rescan (`?force=1`) |
| DELETE | /api/documents/:id | Delete from the vault |
| GET, DELETE | /api/conversations[/:id] | History |
| POST | /api/chat | `{ message, conversationId }`, server sent events: `conversation`, `route`, `status`, `meta`, `forge`, `token`, `done`, `error` |
| POST | /api/voice/stt, /api/voice/tts | Speech to text (multipart `file`), text to speech (`{ text }`, returns WAV) |
| GET, POST | /api/reminders | List, add (`{ text }`) |
| POST | /api/reminders/:id/done, /cancel | Close a reminder |
| GET, POST, DELETE | /api/sources[/:id] | Folders Sentinel reads (`{ path, name }` to add) |
| GET | /api/overview | Coming up dates, library by type, recent documents |
| POST | /api/dates/:id/remind, /dismiss | Turn a found date into a reminder, or hide it |
| POST | /api/documents/:id/reanalyze | Sort a document again |
| GET | /api/filings | Recent Inbox filings |
| POST | /api/filings/:id/undo | Move a filed document back to the Inbox |
| GET | /api/digest | Latest digest (`?preview=1` builds one now) |
| POST | /api/digest/send | Build and send the digest now |
| GET | /api/duplicates | Groups of identical files |
| POST | /api/scan | Camera pages (multipart JPEG or PNG) to one PDF in the Inbox |
| GET | /api/forge/skills, /runs, /audit | Skill Forge state |
| POST | /api/forge/skills/:id/approve, /reject, /disable | Owner decisions |

If `ACCESS_TOKEN` is set, send it in the `x-sentinel-token` header.
