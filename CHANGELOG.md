# Changelog

## 4.0.0 (14 December 2026)

- Inbox auto filing: files in vault/Inbox, app uploads, camera scans and files sent to the Telegram bot are read, renamed "YYYY-MM Title" and moved into a folder for their type. Logged on the Overview tab with Undo. Only the vault's Inbox is ever moved; added folders stay read only.
- Morning digest at DIGEST_TIME (07:30 by default): dates due in the next two weeks, IDs to renew, today's reminders, new and filed documents. Overview card, Telegram, /digest, and "what's due this week?" in chat. Built without AI, so it's instant.
- ID expiry watch: identity documents get their own panel, a 6 month warning (ID_WARN_DAYS) and reminders set that far ahead. Identity documents sorted by an older version are re-read once.
- Camera capture: Scan on the Documents tab takes one or more photos, shrinks them on the phone and saves one PDF to the Inbox for OCR and filing.
- Duplicate finder on the Documents tab; only vault copies can be deleted.
- Diagrams: answers can include Mermaid flowcharts, drawn in the app with a bundled copy (works offline); long chains are drawn top to bottom; click for full size.
- Answers no longer stop mid-sentence: the prompt is kept inside the context window, leaving room for the answer. Source chips show only passages that were used.
- Numbered lists keep counting when the model puts blank lines between items.
- Laptop default models: Qwen3 8B (thinking off) and BGE-M3 embeddings. Mixed embedding sizes during a model switch no longer break search.
- A reminder for a date already inside its warning window is set for tomorrow morning, not the day before.

## 3.0.0 (13 December 2026)

- Folders: add any number of folders to read, alongside the vault. Read only, watched for changes, system folders skipped.
- New formats: Excel (.xlsx, .xlsm), PowerPoint (.pptx, with notes), OpenDocument (.odt, .ods, .odp), web pages, saved emails (.eml), RTF, EPUB, and UTF-16 text files.
- Document intelligence: each document gets a type, a short summary, tags and any renewal, expiry, due or appointment dates. Dates are only kept if they appear in the document.
- Overview tab: dates coming up with one tap reminders, library by type, recently added.
- Smarter answers: summarise or compare named documents, "what documents do I have about...", follow up questions rewritten with context, neighbouring passages included.
- Documents first: answers come from your documents; the web is used only when you ask for it ("search the web", news, weather, /web) or when your documents don't answer. Corrections like "No, I mean in general" go straight to the web.
- Background sorting pauses for questions and new files, and uses a smaller context so it fits a 6 GB graphics card.
- Windows: SQLite module upgraded to 13 (Node 24 support, ready built, no compiling); Start Sentinel restarts a running copy after an update.
- Laptop mode: DuckDuckGo web search, Skill Forge toolbox running natively on Windows, Install Sentinel.cmd (autostart, desktop shortcut, phone access with an app password and https, Forge tools, voice), Stop Sentinel.cmd, background mode with logs, Ollama started automatically.

## 2.0.0 (12 December 2026)

- Web search (SearXNG), web pages, reminders, voice (Whisper and Piper), Telegram, OCR, Skill Forge with sandbox, approvals and audit log.

## 1.0.0 (12 December 2026)

- Document vault, hybrid search, answers with citations, web app, Docker setup.
