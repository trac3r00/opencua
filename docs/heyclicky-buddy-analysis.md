# HeyClicky.app Reverse-Engineering & OpenCUA Buddy Integration Specification

> **Analysis provenance:** Static analysis of `/Applications/HeyClicky.app` performed with **REA `rea-agents` v6.9.0** (macOS arm64 host, 2026-12-10). Every claim below separates **observed** facts from **inferred** behavior and **unknown** runtime details. Static inspection did not execute `HeyClicky.app`.

## 1. Target Identity & Rea Evidence Index

| Artifact / Facet | Observed Facts | Rea Evidence ID |
| --- | --- | --- |
| Bundle directory (`/Applications/HeyClicky.app`) | 429 entries examined, 9 symlinks not followed, directory snapshot SHA-256 `9d4351e04a7ecc85348576347722fe2f64d608158ad54a0ef18724f5fcf226a3` | `ev_0e05938c614af36e9dfa9b41a3241e4cd1fde899458acbc967ec6e91f13bc34a` (summary view `ev_be0320886add9f3063c10b34659ac647c838e023569cea89cab30d0b0b42063c`) |
| `Contents/Info.plist` | Bundle ID `com.humansongs.clicky`, version `1.1.7` (build `76`), `DTSDKName: macosx27.2`, `LSUIElement: true`, `LSMinimumSystemVersion: 14.2`, URL schemes `clicky` / `heyclicky`, 18 localizations, Sparkle auto-update (`SUFeedURL`), Sentry, PostHog, Supabase, Anthropic/OpenAI/Worker endpoints | `ev_ed093b9576436a9254300a8eb78edfdbf12625642f53fa492f61c20a1382b701` |
| `Contents/MacOS/HeyClicky` | 142,192,848 bytes, universal Mach-O (`x86_64` + `arm64`), SHA-256 `ff825ecc564af8d888c4b37bd5d19847dc61e7361967237fa5355ea931a8a539`, PIE enabled, `___stack_chk_fail` present, `LC_CODE_SIGNATURE` present, non-encrypted | `ev_68d02e8627ea6da0a9357432edce898ac020d60ba12b955a5b9467e2e788a0a5` |
| `Contents/Helpers/clicky-harness` | 136,092,800 bytes, universal Mach-O (`x86_64` + `arm64`), SHA-256 `42738cd0406acff30801649778d8b9f7ac4ea69f97da5bb20cddf21b188a0a3b`, PIE enabled, `___stack_chk_fail` present, `LC_CODE_SIGNATURE` present; embeds `@anthropic-ai/claude-code` agent harness runtime | `ev_b2127c3bc2a0e88bd0b1db7488ba4d54405fa3c910c8ff22f35b06907f90faa5` |
| `Contents/Helpers/ClickyBrowserHost` | 225,840 bytes, native messaging bridge for browser extension integration (`ClickyBrowserExtensionID.txt`, `ClickyBrowserSetup.html`) | Filesystem observation |
| `Contents/Resources/ClickyBuildInfo.plist` | Commit `4bcf8b6df`, branch `internal-build` | Filesystem observation |

**Limitations & Unknowns:**
- Code-signature validity, entitlements, and hardened runtime flags (`CodeDirectory`) were not verified (`inspect_signature` was not run).
- Runtime behavior, live network requests, and server-side worker logic at `https://api.heyclicky.com` are unobserved.

---

## 2. How HeyClicky Works: Subsystem Breakdown

Static symbol and resource inspection of `Contents/MacOS/HeyClicky` revealed **297 unique `HeyClicky/*.swift` source paths** (`grep -a -oE 'HeyClicky/[A-Za-z0-9_+./-]+\.swift' /Applications/HeyClicky.app/Contents/MacOS/HeyClicky | sort -u | wc -l`) and **3,132 localized UI strings** (`en.lproj/Localizable.strings`). HeyClicky is a native Swift/AppKit/SwiftUI menu-bar/notch companion (`LSUIElement: true`) organized into five core subsystems:

### 2.1 Permission Onboarding Workflow
**Observed modules:** `PermissionFlowCoordinator.swift`, `PermissionGuideAssistant.swift`, `AgentPermissionsInspector.swift`, `OnboardingTutorialWindow.swift`, `OnboardingStepPrefetch.swift`.

**Observed System Settings deep-links in binary:**
- `x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone`
- `x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`
- `x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture`
- `x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition`
- `x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders`

**Observed step sequence (from `Localizable.strings` `permissions.*` and symbol names):**
1. **Step 1 — Microphone (`requestMicrophonePermissionIfNeeded`):** Requests macOS's native Microphone permission dialog first (`permissions.allowMicrophone`, `permissions.clickAllowInThe`). Only if the user closes or denies the native prompt does the row switch to `Open Microphone Settings` (`Privacy_Microphone`).
2. **Step 2 — Accessibility (System Settings + Drag-and-Drop Guide):** Prompts/opens `Privacy_Accessibility` and attaches a floating drag-and-drop guide (`permissions.imHeyclickyDragMe`: *"I'm HeyClicky — drag me into the list above."* / *"I'm HeyClicky — turn my toggle on above."*) so the user can drag the app directly into the list when macOS fails to auto-list it, or flip its toggle if already listed.
3. **Step 3 — Screen Recording (System Settings + Drag-and-Drop Guide + Test Capture):** Opens `Privacy_ScreenCapture` (*"Drag into 'Screen & System Audio Recording', not the audio-only list."*), attaches `ScreenRecordingGuideBoundaryTracker` / `ScreenRecordingGuideProber`, and verifies access with a single test screenshot (`permissions.letHeyclickyTakeOne`), guiding the user through macOS's Quit & Reopen handoff when required.
4. **Skip-if-granted:** Already-authorized permissions are marked ready (`microphoneIsReady`, `accessibilityIsReady`, `screenRecordingIsReady`) and skipped without reopening System Settings.

### 2.2 Main-Cursor-Following Virtual Cursor
**Observed modules:** `OverlayCursorPerformanceController.swift`, `OverlayCursorStage.swift`, `OverlayCursorSystemVisibilityMonitor.swift`, `ClickyBackgroundCursorControl.swift`, `ClickyPointerEventSource.swift`, `ClickyPointerEvaluationDriver.swift`, `OverlayWindow.swift`.

**Observed state symbols & inferred behavior:**
- Controlled by `isClickyCursorEnabled` and `isClickyCursorDocked`, with smooth fade transitions (`_clickyCursorGoodbyeOpacity`, `_clickyCursorReturnOpacity`).
- Uses `PerformanceCursorFollowRuleInputs` with `cursorFollowLeft` / `cursorFollowRight` side-offset geometry (inferred from symbol names and settings string *"Hides the cursor and stops it from following you"*) so the companion cursor tracks the user's real pointer without covering the click hotspot.
- During agent actions (`ClickyTakeOver.swift`, `ClickyBackgroundCursorControl.swift`), the virtual cursor transitions cleanly from passive follower to active agent indicator (inferred from module names).

### 2.3 MacBook Notch Home & Interactive Surfaces
**Observed modules:** `NotchWindowManager.swift`, `NotchPanel`, `NotchPanelViewState`, `NotchPanelContentView`, `NotchRootView.swift`, `NotchPresenter.swift`, `NotchHoverTickScheduler.swift`, `ClickyDriveNotchState.swift`, `ClickyTopArcGreetingNotch.swift`, `NotchSystemOverlayCoordinator.swift`.

**Observed surfaces hosted inside the notch:**
- **Activity & Agent Status:** `NotchActivitySurface.swift`, `NotchAgentSurface.swift` (active agent count, running tool, pause/stop/archive, *"A job is done"* / *"A job needs you"*).
- **Voice & Text Quick Input:** `NotchVoiceOfferSurface.swift`, `NotchTextInputSurface.swift`, `NotchTextResponseSurface.swift`, `NotchMicrophoneTroubleSurface.swift`.
- **Handoff & Region Selection:** `NotchHandoffSurface.swift`, `HandoffRegionSelectOverlay.swift` (lasso/circle a region while holding shortcut, queue regions for an agent).
- **Hover-to-open home:** *"Try it out! Hover your Mac's notch up top and you'll see me in my new home."* Bundled `Contents/Resources/AGENTS.md` (which documents the `leanring-buddy` target) describes excluding floating `NSPanel` windows from `SCWindow` screen captures (`ScreenshotManager.swift` is cited in `Contents/Resources/AGENTS.md`, not present as a symbol in `Contents/MacOS/HeyClicky`).

### 2.4 Voice, Lasso/Region Handoff & Screen Drawing
**Observed modules:** `RealtimeDuplexAudioEngine.swift`, `RealtimeMicrophoneCapture.swift`, `OneBrainVoice.swift`, `AppleSpeechTranscriptionProvider.swift`, `DictationGeminiTranscriber.swift`, `HandoffRegionSelectOverlay.swift`, `ScreenDrawingCanvas.swift`, `ScreenDrawingNativeEngine.swift`, `AnnotationOverlay.swift`.

- Hold-to-talk hotkey (`ClickyHotkeyConfiguration.swift`) captures voice + active screen/lasso region.
- Supports both Apple Speech fallback and real-time voice/LLM transcription, plus on-screen vector/annotation drawing (`clicky-draw-engine.js`, `clicky-three.js`).

### 2.5 Multi-Agent & Harness Architecture
**Observed modules & resources:** `AgentHarnessRunnerRuntime.swift`, `AgentHarnessRunnerProcess`, `AgentHarnessMCPServer`, `AgentHarnessLocalMCPCommand`, `CodexAgentSession.swift`, `CodexRuntimeBridge.swift`, `ClickyLoopbackMCPServer.swift`, `ClickyBrowserBridge.swift`, `ClickyModelInstructions.md`, `ClickyCodexModelCatalog.json`, `claude-code.md`, `codex.md`, `ClickyIntegrationSkills/*` (Gmail, Google Docs, Google Tasks, Linear, Jira, HubSpot, Salesforce, Microsoft Teams, ClickUp, Dropbox, Outlook).

- HeyClicky runs background jobs through an isolated local harness runner (`Helpers/clicky-harness`) and a loopback MCP server (`ClickyLoopbackMCPServer.swift`).
- Bundled skill docs (`claude-code.md`, `codex.md`) explicitly reference Hermes Agent orchestration patterns for delegating to Claude Code CLI and Codex CLI.

---

## 3. Feature Mapping: HeyClicky -> OpenCUA Buddy System

| HeyClicky Feature | OpenCUA Before | OpenCUA Integrated Implementation |
| --- | --- | --- |
| **1. Mic-first -> System Settings Drag-and-Drop Permissions** | `permission-guide.ts` walked Accessibility -> Screen Recording -> Automation only; no `Privacy_Microphone` pane or mic-first step. | Added `PRIVACY_PANES.microphone`, `includeMicrophone` option in `grantPermissions()` (requests native Microphone first, falls back to `Privacy_Microphone` on denial, then Accessibility & Screen Recording with attached `permission-drag` panel, skipping already-granted steps), and `opencua buddy setup`. |
| **2. Main-Cursor-Following Virtual Cursor** | `cursor-overlay.m` only rendered agent-driven positions; no passive main-cursor follower. | Added `MainCursorFollower` (`packages/core/src/buddy/cursor-follow.ts`) with damped following, left/right non-occluding side offset, dock/yield when disabled or agent-active, persisted `cursorFollow` / `cursorFollowSide` in `hud-settings.ts`, and `opencua buddy cursor-follow on\|off\|status\|run`. Strictly overlay-only (never moves OS mouse or steals focus). |
| **3. MacBook Notch HUD Support** | `buddy-hud.m` pinned the status pill to bottom-center (`kStatusBottomGap = 22`) only. | Added `HudPlacement = "bottom" \| "notch"` in `hud-settings.ts`, `--placement <bottom\|notch>` and `hudPlacement` config reading in `packages/core/native/buddy-hud.m` (anchoring into `safeAreaInsets.top` notch housing on notched Macs, or top-center on non-notched displays, while keeping `NSWindowSharingNone` and non-activating panel), and `opencua buddy notch on\|off\|status`. |
| **4. Multi-Agent & Bot Support** | `HarnessId` had `claude`, `codex`, `omo`, `bop`, `hermes`, `custom` (missing `openclaw` and `grok`); no buddy agent registry or dispatch CLI. | Extended `HarnessId` + `KNOWN_HARNESSES` with `openclaw` (`OpenClaw` / `OC`) and `grok` (`Grok Bot` / `GRK`); added `packages/core/src/buddy/agents.ts` (`BUDDY_AGENTS` registry covering all 7: `claude`, `codex`, `omo`, `hermes`, `openclaw`, `grok`, `bop` + `custom`), and `opencua buddy agents` + `opencua buddy ask <prompt> --agent <id>`. |
| **5. Background Jobs, Steering, Multi-Region Queue, History, Routines, Dictionary, 3-Slot Skills & Voice/Hotkey** | Absent from OpenCUA Buddy. | Added `packages/core/src/buddy/jobs.ts` (`jobs.json`, `--background` detached spawn + `SIGTERM` `job stop`, `job steer`, `history.jsonl`), `assistant.ts` (`lasso --queue`, `queue list\|clear`), `routines.ts` (5-field cron validation, `routine tick`, disabled guard), `knowledge.ts` (`dictionary.json` + 3-slot `skills.json` injected into `buddy ask`), `buddySpeakAnswers` / `buddyVoiceProvider` / `buddyShortcut` in `hud-settings.ts` (with `/usr/bin/say` TTS + chord validation), and `opencua buddy job\|queue\|history\|routine\|dict\|skill\|voice\|hotkey`. |
| **6. Non-Intrusive UX Guarantee** | OpenCUA background-only cursor & non-activating HUD. | Preserved 100%: buddy never raises windows over the user, never takes keyboard focus (`canBecomeKeyWindow = NO`), never hijacks the OS mouse, and skips already-granted permission prompts. |

---

## 4. Detailed Feature-by-Feature Comparison: HeyClicky vs OpenCUA Buddy

The table below is a historical implementation inventory, not evidence of equivalent behavior across applications. In particular, a microphone and transcription provider alone did not implement dictation into the original editor. The current Mac drawer separates **Voice**, **Dictate**, **Guide me** and **Run agent**. See [Buddy on Mac](reference.md#buddy-on-mac-ask-dictate-guide-or-delegate) for the controls, on-device writing suggestions and unsupported editor cases. Compare the public [HeyClicky](https://www.heyclicky.com/) and [Coauthor](https://coauthor.so/) workflows separately from any claims about product parity.

| Category | Feature | HeyClicky (`/Applications/HeyClicky.app`) | OpenCUA Buddy (Current Implementation) | Status & Gap Notes |
| --- | --- | --- | --- | --- |
| **Permissions** | Microphone-first onboarding | Native Microphone prompt first -> fallback to `Privacy_Microphone` | `NSMicrophoneUsageDescription` in `opencua-mcp.app` + `kTCCServiceMicrophone` / `requestMicrophone()` + `grantPermissions({ includeMicrophone: true })` + `opencua buddy setup` | **Matched** (live macOS dialog untested due to non-intrusive rule) |
| **Permissions** | System Settings drag-and-drop | Floating guide attached to Accessibility & Screen Recording panes | Native `permission-drag` row attached to Privacy list + Accessibility & Screen Recording panes; skips already-granted permissions | **Matched** |
| **Virtual Cursor** | Follow main cursor | `OverlayCursorPerformanceController` (`cursorFollowLeft`/`Right`, dock & fade) | `MainCursorFollower` (`left`/`right` non-occluding offset, damping, dock on disable/agent-active) + `opencua buddy cursor-follow on\|off\|status\|run` | **Matched** (overlay-only, never moves OS mouse) |
| **Notch HUD** | MacBook notch & Windows top-bar | `NotchWindowManager` (`NSPanel`, hover-to-open home, excluded from captures) | OpenCUA-styled 6-button pill (`Pause`, `Takeover`, `Lasso`, `Draw`, `Voice`, `Notch toggle`) in `buddy-hud.m` (`--placement notch`, `--self-test` hit-test verified) + Windows WPF top-center bar (`platform-windows.ts`) | **Matched (macOS + Windows)** — all 6 buttons hit-tested & action-verified via `--self-test` |
| **Voice & Hotkey** | Push-to-talk hotkey, STT & TTS | `ClickyHotkeyConfiguration`, `RealtimeDuplexAudioEngine`, Apple Speech + Gemini | Native macOS `voice-input` (`SFSpeechRecognizer` + `AVAudioEngine`), Windows `System.Speech` STT/TTS, Whisper & Gemini HTTP STT, `PushToTalkDetector` + `parseHotkeyChord` (macOS flag masks + Windows VK codes), `opencua buddy listen\|speak\|voice\|hotkey` | **Matched (macOS + Windows)** |
| **Screen Drawing** | Annotations & sticky notes | 53 Swift modules + `clicky-draw-engine.js` / `clicky-three.js` | `packages/core/src/buddy/drawing.ts` (`stroke`, `highlight`, `box`, `circle`, `arrow`, `sticky`, SVG export) + native `buddy-hud --draw-snapshot` offscreen renderer + `opencua buddy draw add\|list\|remove\|clear\|svg` | **Matched (2D Annotations & Sticky Notes)** |
| **Browser / SaaS** | Chrome extension & 11 OAuth connectors | `ClickyBrowserHost` + 11 OAuth connectors | Excluded by user direction (handled by OpenCUA/agent MCP ecosystem) | **Excluded** |
| **Business / Cloud** | Paywall, Supabase auth, PostHog/Sentry | 12 Swift modules + `api.heyclicky.com` | Excluded by user direction (100% local-first, zero telemetry, no paywall) | **Excluded** |
