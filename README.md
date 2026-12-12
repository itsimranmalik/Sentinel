# Sentinel v1

Sentinel is a private assistant for your own documents. You put files in a vault folder on your NAS, ask questions from your phone or computer, and get answers that cite the document and page they came from. The AI model runs on your laptop. Nothing is sent to any outside service.

## How it fits together

| Part | Runs on | Job |
| --- | --- | --- |
| Brain (this repo) | NAS, in Docker | Watches the vault, indexes documents, searches them, serves the app |
| Ollama | Laptop with an NVIDIA GPU | Runs the chat model and the embedding model |
| Web app | Phone or computer browser | Ask questions, add documents, view sources |
| Tailscale | All three | Private network between them, nothing exposed to the internet |

When the laptop is asleep, the app still opens and still finds matching passages by keyword. It just can't write an answer until the laptop is back. New files added while the laptop is asleep are indexed automatically once it wakes (checked every minute).

## What's in v1

- Document vault on the NAS: PDF, Word (.docx), .txt, .md, .csv, .json and .log files, in any subfolders
- Automatic indexing when files are added, changed or deleted; unchanged files are never processed twice
- Hybrid search: meaning (vectors via sqlite-vec) plus exact words (SQLite full text search)
- Streaming answers with numbered citations; tap a citation to see the passage and open the file at the right page
- Conversation history with follow-up questions
- Installable web app with upload, rescan, delete and re-read per document
- Optional access token on top of Tailscale
- Status panel showing laptop, models, documents and indexing progress

Planned for later phases: voice (Whisper and Piper on the laptop), Telegram, web search through SearXNG, and the Skill Forge.

## Setup

You need: the laptop with Ollama, a NAS that runs Docker with SSH on, and Tailscale on the laptop, NAS and phone. Allow about an hour, mostly downloads.

### 1. Tailscale

Install Tailscale on the laptop, the phone and the NAS, signed in to the same account. In the Tailscale admin page, note the laptop's address and the NAS's address (both start with 100).

### 2. Laptop: Ollama and models

1. Install Ollama from https://ollama.com/download
2. In PowerShell:

   ```
   ollama pull llama3.1:8b
   ollama pull nomic-embed-text
   ```

3. Let the NAS reach Ollama. In Windows, open "Edit environment variables for your account", add `OLLAMA_HOST` with value `0.0.0.0`, then quit Ollama from the system tray and start it again.
4. Allow the port from Tailscale only. PowerShell as administrator:

   ```
   New-NetFirewallRule -DisplayName "Ollama Tailscale" -Direction Inbound -Protocol TCP -LocalPort 11434 -RemoteAddress 100.64.0.0/10 -Action Allow
   ```

5. Set the laptop never to sleep when plugged in (Settings, System, Power).

Check: on the phone with Tailscale on, open `http://<laptop address>:11434`. It should say "Ollama is running".

### 3. NAS: start Sentinel

1. Copy this whole `sentinel` folder to the NAS, for example into a shared folder so it ends up at `/volume1/docker/sentinel`. Keep the empty `vault` and `data` folders.
2. SSH into the NAS and run:

   ```
   cd /volume1/docker/sentinel
   cp .env.example .env
   id
   nano .env
   ```

3. In `.env`, set `OLLAMA_URL` to `http://<laptop address>:11434`, and set `PUID` and `PGID` to the uid and gid numbers that `id` printed. Save with Ctrl+O, Enter, Ctrl+X.
4. Build and start (the first build takes a few minutes):

   ```
   docker compose up -d --build
   docker compose logs -f
   ```

   You should see `Ollama online` and `Vault scan found N supported files`. Press Ctrl+C to leave the logs.

If your NAS's Docker app has a "Project" or "Compose" screen, you can instead create a project pointing at this folder and start it there.

### 4. Add documents and test

Copy a few documents into the `vault` folder on the NAS (from File Explorer, like any shared folder), or use Add documents in the app. Then open `http://<NAS address>:8080` and ask a question only those documents can answer. The answer should show numbered sources.

### 5. Phone

With Tailscale on, open `http://<NAS address>:8080`. On iPhone tap Share, then Add to Home Screen. On Android tap the menu, then Add to Home screen.

Optional: for HTTPS and a proper installed app with offline start, run `tailscale serve --bg 8080` on the NAS and open the `https://` address it prints instead.

## Everyday use

- Add documents by copying them into `vault`, or with Add documents in the app (saved into `vault/Uploads`)
- Remove a document by deleting it from `vault`, or with the bin icon in the app
- Rescan vault forces a full check; it's also done automatically every 30 minutes
- Scanned PDFs (pictures of pages) have no text, so they show "No text". OCR is planned for a later phase

## Updating

Copy the new code over the old, keeping your `.env`, `vault` and `data` folders, then:

```
docker compose up -d --build
```

## Troubleshooting

| What you see | Likely cause | Fix |
| --- | --- | --- |
| Status says "Laptop offline" | Laptop asleep, Ollama closed, or OLLAMA_HOST not set | Wake the laptop, start Ollama, repeat setup step 2.3 |
| Status says "Model missing" | A model wasn't pulled | Run the `ollama pull` commands on the laptop |
| App won't open on the phone | Tailscale off on the phone | Turn Tailscale on |
| Container keeps restarting | Permission problem on `data` | Check PUID and PGID match `id`, then `docker compose up -d` |
| A document shows Error | Damaged or password protected file | Open the file on a computer to check it; remove the password and copy it in again |
| Answers miss things you know are there | Passage threshold too strict | Raise `MAX_DISTANCE` to 0.7 in `.env`, then `docker compose up -d` |
| Answers are slow | Model too big for the GPU | Set `CHAT_MODEL=qwen2.5:7b` in `.env` and pull it on the laptop |

Logs: `docker compose logs --tail 200`. Health: `http://<NAS address>:8080/api/health`.

## Changing the embedding model

If you change `EMBED_MODEL`, every document is re-indexed automatically, because the old vectors don't match the new model.

## Privacy rules

- Never forward NAS or laptop ports on your router. Tailscale is the only way in.
- Sentinel calls only the Ollama address in `.env`. It has no analytics and no cloud API keys.
- Back up the `sentinel` folder. `vault` holds your documents and `data/sentinel.db` holds the index and conversations.

## Honest expectations

A local 8B model is good at finding and summarising what's in your own documents. It is weaker than large cloud models at hard reasoning, and that's the trade for keeping everything private and free.

## Design decisions

- **Vanilla JavaScript app, no build step.** The brief suggested React with Vite. A single page app with no build keeps the Docker image small and the app easy to change, and loses nothing at this size.
- **Mozilla's pdf.js for PDFs.** The brief named pdf-parse, which failed on ordinary PDFs in testing; pdf.js is the reader inside Firefox and handles far more files.
- **Hybrid search.** Vector search catches meaning; keyword search catches exact names, numbers and registrations. Keyword search also keeps working when the laptop is off.
- **Polling the vault.** File change events don't always arrive from network shares, so the vault is checked every 5 seconds by default (`WATCH_POLLING`).
- **One file indexed at a time.** Keeps the NAS and the laptop GPU responsive.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | /api/health | Status of Ollama, models, documents, indexing |
| GET | /api/documents | List documents |
| POST | /api/documents | Upload files (multipart, field `files`) |
| GET | /api/documents/:id/file | Open the original file |
| POST | /api/documents/:id/reindex | Re-read one document |
| DELETE | /api/documents/:id | Delete a document from the vault |
| POST | /api/reindex | Rescan the vault (`?force=1` re-reads everything) |
| GET | /api/conversations | List conversations |
| GET | /api/conversations/:id | Messages with their sources |
| DELETE | /api/conversations/:id | Delete a conversation |
| POST | /api/chat | `{ message, conversationId }`, streams server sent events: `meta`, `token`, `done`, `error` |

If `ACCESS_TOKEN` is set, send it in the `x-sentinel-token` header.
