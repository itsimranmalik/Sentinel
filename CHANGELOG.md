# Changelog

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
