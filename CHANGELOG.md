# Changelog

## v2.1.0 (2026-12-26)

### New
- **Use MUGEN from your phone or any browser**: Turn on Settings, Phone & web and scan the code. You can then read and continue your chats, start work and answer approvals from your phone while your PC does the work. It is off until you turn it on, and messages are locked so only your own devices can read them.
- **MUGEN on the web**: Chat with MUGEN at mugenai.me in any browser, on a computer or a phone. No account needed.

### Improved
- **Safer updates**: MUGEN now checks each update before installing it, starts it once to be sure it works, and puts the previous version back if anything goes wrong.
- **Better long chats**: Each model now uses its own real context limit, and an answer that gets cut off continues by itself.
- **High and Max thinking really think harder**: These levels now send the matching setting to every model that supports it.
- **The agent can see its screenshots**: With your own model that reads images, the agent now looks at the screenshots it takes.

### Fixed
- **Ask mode really asks**: MUGEN now shows Allow or Deny before it runs a command or an MCP tool on the default model.
- **Read-only mode is really read-only**: Commands, file edits and MCP tools are now blocked in this mode.
- **Hindi and short messages**: Requests in Hindi, Hinglish or just a few words can use all tools again.
- **Better privacy**: Searches no longer show the contents of .env and key files, and other websites can no longer reach MUGEN on your computer.

## v2.0.2 (2026-12-22)

### New
- **Images right in the chat** — while an image is being made you see a live "Creating image" animation, then the picture appears in the chat with a download button.
- **Sub-agents** — the agent can start several helpers at once (research, finding code, review, coding) and use their results to finish faster.

### Improved
- **Free image generation that works** — images now come from a free FLUX model with a backup service. No account or key needed, and no more "Invalid credential" errors with MUGEN models.
- **Cleaner to-do list** — only real steps, as many as the job needs, with the current step clearly marked and finished steps crossed out.
- **Summary at the end** — the agent's wrap-up now appears after its work, not at the top.

### Fixed
- **Setup stuck on "Auto-update from GitHub"** — Setup no longer hangs: downloads are faster, every step shows a live timer and has a time limit, and if the update can't finish Setup installs the bundled version instead.

## v2.0.1 (2026-12-19)

### Fixed
- **Coding works again after updating**: the 2.0 update removed the coding agent on some PCs ("MUGEN CLI is not installed"). It is reinstalled automatically, with automatic IP rotation as before.
- **New threads start clean in No project**: each thread without a project now has its own folder, so a new thread no longer shows the old thread's files.

## v2.0.0 — MUGEN 2.0 (2026-12-19)

![MUGEN 2.0](public/whats-new/v2-banner.png)

A faster MUGEN with a voice, a full IDE, a media hub and a life in the background.

### New
- **Meg's new live voice** — talk to Meg like a phone call: a living orb, any language detected automatically, replies that start in about a second, and you can talk over her to interrupt. Optional real human voices (ElevenLabs).
- **New IDE mode** — a full editor workspace next to the chat.
- **Music, movies, series & anime** — search, stream and watch right inside MUGEN.
- **Background running** — close the window and MUGEN keeps working in the system tray.

### Improved
- **Builds projects faster and better.**
- **To-do list updated** — fixed and refreshed so progress is always accurate.
- **Updates restart themselves** — after an update installs, MUGEN restarts its server and shows what's new.

### Fixed
- **IP limit** — free model usage no longer stops at the per-IP limit.
- **New thread opening old project code** — a new thread now starts clean.
- **Stop / restart clearing history** — the conversation is kept.
- **Tray icon** — shows the MUGEN logo.

And much more under the hood.
