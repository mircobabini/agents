# Changelog

All notable changes to Stranger Agents are documented in this file.

## [0.2.0] - 2026-12-28

### Added
- **Harness sessions & Orchestrator:** Run interactive Claude Code, Codex, Antigravity (`agy`), pi, and shell sessions from the web UI via `herdr`, including remote herdr hosts (`herdr-host-agent`), an Orchestrator workspace with managed workers, structured 1-3-1 decision cards, a durable SQLite task ledger, and explicit model/effort pinning.
- **Voice mode & screen recording:** Composer voice mode (push-to-talk and live realtime speech-to-speech with barge-in and strict noise gating), plus built-in quick/HQ screen recordings with mic picker and level meter.
- **Shared browser & Apps Hub:** Workspace-embedded shared Chromium browser view (`browser` feature) and an Apps Hub (`config/apps.json`) for launching origin-isolated local or remote companion apps from the rail.
- **Bundled plugins & workspace connections:** Added `wordpress`, `google` (Docs + Drive), `youtube`, `kit` (draft-safe Kit.com v4 API proxy), `grok`, `perplexity`, `firecrawl`, `spotify`, and `video` plugins, plus encrypted per-user (`settings:userSecrets`) and shared admin (`settings:sharedSecrets`) loopback connection proxies for sessions.
- **Feeds, video watching & digest posts:** Read-only team access for Feeds, experimental Gemini video watching for YouTube feed items, scheduled markdown/MDX digest posts with a coverage ledger, and configurable per-depth reading models and effort levels.
- **Companion gateway:** Added Ember chat and embeddable Webchat platform adapters, pluggable post-draft `review_passes`, authenticated `tools.url_guards`, Slack hex-swatch ID protection, Discord turn eyes reactions, peer-bot handoffs, and fixed content-free interim hold-on notes during verification regens.
- **UI, branding & PWA:** Custom branding color schemes (`config/branding.json`), workspace file browser with image previews and downloads, inbox double-click pinning, viewer-driven session polling, and PWA navigation / app-update prompts.

### Changed
- Standardized naming on Stranger Agents across UI, docs, and storage keys.
- Improved session watcher efficiency, `herdr` process spawning, and context compaction reliability.

## [0.1.0] - 2026-10-24

### Added
- Initial release of Stranger Agents: local-first AI chat workspace with first-class artifact/document panel, direct Anthropic/OpenAI/Google/OpenAI-compatible providers, auto model routing, SQLite persistence, plugin architecture, skills, AutoMem semantic memory integration, background jobs, Feeds reader, and companion Slack/Discord gateway.
