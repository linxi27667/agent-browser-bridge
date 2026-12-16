# Agent Browser Bridge

A small local bridge that lets Codex / Cursor / Antigravity agents connect to a dedicated Microsoft Edge or Google Chrome debug window.

It supports Edge and Chrome on Windows through the same Chromium DevTools Protocol. Default to a dedicated profile with `--remote-debugging-port`; that path does not show the Edge Allow prompt. Each connection is checked against its local debug port, browser type, profile folder, and proxy setting before page access.

## Unified browser and desktop workflows

The browser engine remains JavaScript/Node.js; the optional native desktop engine is the Rust `agent-desktop` CLI. They cooperate through an asynchronous adapter, without rewriting either engine or mixing their element refs.

```powershell
node cli/agent.cjs --help
node cli/agent.cjs doctor
node cli/agent.cjs route --url https://example.com
node cli/agent.cjs browser scenes
node cli/agent.cjs --scene smoke browser snap --open-url https://example.com
node cli/agent.cjs --write --scene smoke browser hover-click ".todo-list li" "button.destroy"
node cli/agent.cjs desktop apps
node cli/agent.cjs desktop tray
node cli/agent.cjs desktop windows
node cli/agent.cjs desktop capabilities --app notepad.exe --no-snapshot
node cli/agent.cjs desktop snapshot --app notepad.exe -i --compact
node cli/agent.cjs desktop find --app notepad.exe --role button --first
node cli/agent.cjs --write desktop select @s1:e2 "Option B"
node cli/agent.cjs --write --mode exclusive desktop open-app --app wecom
node cli/agent.cjs --write --mode exclusive desktop tray --app wechat
node cli/agent.cjs --write --mode exclusive desktop ensure-ready --app notepad.exe
node cli/agent.cjs desktop ocr --app WXWork.exe --region header --find "文件传输助手"
node cli/agent.cjs --write --mode exclusive desktop click-text --app WXWork.exe --text "文件传输助手" --region sidebar --scroll-retries 3
node cli/agent.cjs --write --mode exclusive desktop chat-send --stdin
node cli/agent.cjs --write desktop deliver --stdin
node cli/agent.cjs --write --mode exclusive desktop batch --stdin
node cli/agent.cjs run --file .\my-reviewed-workflow.cjs
```

`node cli/agent.cjs` (`npm run agent -- <command>`) is the **single canonical CLI** for both browser and desktop tasks (with per-subcommand `--help` and natural-language `route "<task>"` recommendations). Legacy `cli/abb.cjs` and `cli/run.cjs` remain only for `GcWebAuto` shared-file compatibility and print a redirect notice when `cli/agent.cjs` is present; legacy PowerShell desktop helpers (`invokeNamedButton`, `focusNamedWindow`, `sendKeysToNamedWindow`, `captureNamedWindow`) throw `LEGACY_INTERFACE_DISABLED` by default outside isolated GUI tests. `npm test` runs without visible desktop fixtures; `npm run test:desktop` explicitly enables the isolated GUI checks and can take focus. `npm run smoke:workflow` checks the combined workflow against isolated fixtures without physical input. Report each result separately; fixture success does not establish correctness in an untested business application. For hosts that isolate shell commands on a hidden desktop, `node cli/mcp.cjs` (`npm run mcp`) also exposes an official MCP server (`--stdio` or loopback-only Bearer-authenticated Streamable `--http`).

### Desktop UX & Reliability (`win-helper-v5`)

- **Running-process-first discovery & Windows 11/10 System Tray (`后台任务`) wake**: `appRegistry.resolveAppSpec` checks live running processes (`win-helper` `find-proc`) FIRST, then Windows Registry (`InstallPath`), then fallback `candidatePaths` — preventing stale secondary installs (e.g. `Program Files\Tencent\Weixin` vs live `C:\Weixin\Weixin.exe`) from stealing launches. `winHelper` (`tray-list` / `tray-activate`, CLI `desktop tray`, MCP `desktop_query(action:'tray')` & `desktop_act(command:'wake-tray')`) supports both Windows 11 `TopLevelWindowForOverflowXamlIsland` XAML Island hidden-icon popups (with `DWMWA_CLOAKED` filtering) and Windows 10 `NotifyIconOverflowWindow`, waking tray-hidden apps before falling back to `Explorer.Application.ShellExecute`.
- **Cross-app isolation, auxiliary popup filtering & `<0.6s` WeChat QR fast-fail**: `appRegistry` enforces strict `wechat` (`Weixin.exe`/`WeChat.exe`) vs `wecom` (`WXWork.exe`) isolation even when both processes coexist or `windowId` is combined with `app`, and filters auxiliary popups (`智能助理`, `预览`, etc.) in favor of the main window. On WeChat 4.x `296×388` login dialogs, `ensureWindowReady` strengthens foreground activation with `HWND_TOPMOST/NOTOPMOST` and runs OCR upfront to fast-fail in `<0.6s` (`WECHAT_LOGIN_REQUIRED`) when QR scan or phone confirmation is needed rather than stalling 15s, while automatically pressing `Return` on `"进入微信"` quick-login prompts.
- **CJK OCR radical folding**: `winHelper` normalizes and folds common Windows `Windows.Media.Ocr` CJK radical splits (e.g., `文亻牛传输助手` / `文亻制专输助手` -> `文件传输助手`) while preserving strict full-line prefix/length contamination guards in `isStrictHeaderLineMatch`.
- **`14ms` single-process cursor restore (decoupled from `adBatch`), click-through ripple & `saveAfterShot`**: `deliverChatSessionVerified` moves composer coordinate clicking out of the multi-second clipboard/paste `adBatch` into standalone single-process `click-restore` (~`14ms` return to the user's cursor, down from `2,106ms`), while rendering an optional `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE` blue ripple overlay (`ripple`, `--no-ripple`), respecting active user pointer movement (`humanGuardMs`), and supporting `clickMode: 'message'`, `navigationMode: 'keyboard_first'`, `saveAfterShot` (`afterShotPath`), and mandatory target validation on `desktop shot` / `desktop_shot`.

The new entry defaults to read-only cooperative operation. `--write` allows supported changes; known foreground operations additionally require `--mode exclusive`. These switches express the workflow's execution policy, not new business authorization. Text goes through stdin, and every `desktop.ad*` JavaScript call must be awaited. The four original PowerShell helpers remain legacy APIs and do not inherit this policy.

Use APIs, CLIs, or direct file processing before automating a UI. Use CDP for web content, UI Automation for native controls, and physical input only when necessary. A workflow step counts as verified only when its explicit postcondition returns `true`; a successful dispatch alone is insufficient. No uncertain action is automatically retried.

Read the [complete Chinese usage and recovery guide](docs/automation.md) before running a workflow. Trusted workflow JavaScript is executable code, not a security sandbox. Cooperative mode rejects known foreground commands; it cannot prevent an application from opening its own UI or stop a human from using the shared desktop.

## Hybrid AX/DOM Snapshot, Semantic Locators & Code-First Runner (0.7.0)

v0.7.0 integrates the open-source capabilities of `vercel-labs/agent-browser` (hybrid ARIA + cursor-interactive DOM snapshot, hidden radio/checkbox promotion, durable `@e1` refs, LCS `diffSnapshots`) and `citrolabs/ego-lite` (semantic locators, actionability hit-test, code-first runner with `page-context-guard`, and structured site `learnings/`), while keeping 100% of AgentBrowserBridge's security invariants (`guardExpression` + dedicated profile verification):

| Capability | API / Syntax | Description |
| --- | --- | --- |
| Hybrid Snapshot | `snapshot(page, guard, opts)` / `snapshotText(page, guard, opts)` | Extracts ARIA roles + custom `cursor:pointer` / `onclick` / `tabindex` elements + promotes hidden radio/checkboxes into `@e1`, `@e2` refs |
| Snapshot Diff | `diffSnapshots(before, after)` | Line-level LCS diff returning only `{ changed, additions, removals, diff }` after an action |
| Ref & Semantic Locators | `@e1`, `role:button[name="查询"]`, `text="数电票"`, `.t-select-option:text-is("取得发票")`, `button:has-text("导出") >> nth=0` | Supported across `waitForSelector`, `fillNative`, `clickNative`, `clickByBox`, `dragByBox`, `selectOption`, `readUnique`, `captureUniquePng` |
| Code-First Runner | `npm run exec -- --code "..."` / `cdp.runScript(code)` | Executes multi-step automation in one turn and intercepts accidental `document`/`window`/`location` calls in Node |
| Site Learnings | `loadSiteLearning(url)` / `runSiteTool(site, tool, args, ctx)` | Reusable domain knowledge and read-only tools under `learnings/` (`k3cloud`, `etax-gd`) |

Example (Observe -> Act by `@ref` or semantic locator -> Diff):

```js
const cdp = require('./lib/cdp');
await cdp.withDedicatedTab({ url: 'https://example.com', ownerTag: 'agent-A' }, async (page) => {
  const guard = 'location.hostname === "example.com"';
  const before = await cdp.snapshot(page, guard, { interactiveOnly: true });
  await cdp.fillNative(page, '@e1', '26442000', guard);
  await cdp.clickByBox(page, 'role:button[name="查询"]', guard, { checkIntercept: true });
  const after = await cdp.snapshot(page, guard, { interactiveOnly: true });
  console.log(cdp.diffSnapshots(before, after).diff);
});
```

## Multi-agent single-port concurrency & zero-focus-steal background mode (0.6.0–0.10.0)

One dedicated debug browser port can drive multiple pages concurrently over a single multiplexed CDP WebSocket (`connectBrowser()` + flat `sessionId`s) without jumping focus away from the user's active tab or window:

| Mechanism | API / CLI | Role |
| --- | --- | --- |
| Target lease | `acquireTargetLease` / `withDedicatedTab` / `withLeasedTarget` | One task per `targetId`; conflict throws `CDP_TARGET_LEASED` |
| UI short lock | `withUiLock` (auto via `page.autoUiLock`) | Serialize click / fill / drag / key / screenshot on one port |
| Non-stealing attach | `activate: 'on-demand' \| 'never' \| 'always'`, `--no-activate` | Default `'on-demand'` never activates on semantic `fillNative`/`typeKeysSafe`/`clickNative`/`hover`/`hoverAndClick(CSS)`/`pressKey`; `'never'` / `--no-activate` suppresses `Target.activateTarget` even on screenshots and box clicks |
| Isolated background window | `browser open <url> --new-window --background` | Opens a separate non-minimized AI window (with `CalculateNativeWinOcclusion` disabled in `launch-profiles.json`) so screenshots and canvas/box clicks work silently behind user windows |
| Tab strip AI indicator | `installTabIndicator` / `browser mark` / `browser unmark` / `--no-tab-indicator` | Marks controlled HTTP(S) tabs in the tab bar with `[AI] ` (or `[AI待验证] ` during human auth wait), a green/amber SVG `AI` favicon, and a 2px top edge bar — stripped from snapshots/screenshots and auto-restored on exit/expiry |
| Single-port runner | `runConcurrentTabs(tasks, opts)` / `automation.browser.runConcurrentTabs` | Cross-origin parallel execution over one WS; same-origin serial by default (`allowSameOriginParallel: true` in read-only mode) |
| CLI tab allocation | `browser open <url> [--new-tab\|--new-window] [--background]` & `browser locks` | Allocate isolated `targetId`s and inspect active leases / UI lock before pinning `--target <id>` |

Recommended JS pattern (one browser connection, multiple concurrent tabs):

```js
const cdp = require('./lib/cdp');
const results = await cdp.runConcurrentTabs([
  { id: 'site-a', url: 'https://site-a.example.com', fn: async (page) => cdp.snapshotText(page, 'true') },
  { id: 'site-b', url: 'https://site-b.example.com', fn: async (page) => cdp.snapshotText(page, 'true') },
], { maxConcurrency: 4 });
```

CLI concurrent & zero-focus-steal background pattern (run against an isolated window or background tab without interrupting your foreground work):

```powershell
# Separate non-minimized AI window (supports silent screenshots & box clicks with --no-activate):
node cli/agent.cjs --scene k3 browser open https://site-a.example.com --new-window --background
node cli/agent.cjs --scene k3 --mode exclusive --no-activate browser shot --target <TARGET_ID_A>

# Or parallel background tabs on the same window:
node cli/agent.cjs --scene k3 browser open https://site-b.example.com --new-tab --background
node cli/agent.cjs --scene k3 browser snap --target <TARGET_ID_B>
node cli/agent.cjs --scene k3 browser mark --target <TARGET_ID_B> --label "AI"
node cli/agent.cjs --scene k3 browser unmark --target <TARGET_ID_B>
node cli/agent.cjs --scene k3 browser locks
```

Same site + same account writes must still be serial at the business layer. Heavy or multi-account work should use another `-Scene` / port. Lock files: `%LOCALAPPDATA%\AgentBrowserBridge\locks` (`BROWSER_BRIDGE_LOCK_DIR` for tests).

## Start Edge & Chrome (with Hidden-Desktop / Ghost Guard)

Check status first without spawning a process:

    pwsh -NoProfile -File .\lib\profile\Start-DebugBrowser.ps1 -Browser Edge -Scene K3Cloud -Port 9224 -CheckOnly -Json

Provision or repair standardized desktop shortcuts (safe from isolated Agent terminals):

    pwsh -NoProfile -File .\lib\profile\Setup-DebugShortcuts.ps1 -Browser Edge -Scene K3Cloud -Port 9224

Start from an interactive desktop (`WinSta0\Default`):

    pwsh -NoProfile -File .\lib\profile\Start-DebugBrowser.ps1 -Browser Edge -Port 9224
    pwsh -NoProfile -File .\lib\profile\Start-DebugBrowser.ps1 -Browser Chrome -Port 9222

If invoked from an isolated Agent desktop (`WinSta0\exebox-*`) or `KILL_ON_JOB_CLOSE` job, `Start-DebugBrowser.ps1` fails fast with `ERR_HIDDEN_DESKTOP_LAUNCH` (instead of spawning an invisible ghost browser that locks the profile) and tells the user to double-click the desktop shortcut.

If both are running at once, use different ports and different profile folders. The default profile folders are under %LOCALAPPDATA%\AgentBrowserBridge\profiles, outside this repository.

The first time, the dedicated-browser flow opens a fresh profile. Look up the site in the local Obsidian `密码簿.md`, sign in once in that window, and reuse the same profile later. The bridge never copies sign-in state or cookies from the daily browser.

`Connect-ExistingEdge.ps1` is a legacy attach for the daily Edge profile. It needs `edge://inspect/#remote-debugging` and may show “是否允许远程调试？” on every new browser WebSocket. Do not use it unless the user explicitly asks again.

## Install and verify

Requires Node.js 22 or newer.

    npm ci --ignore-scripts
    npm test

The launcher prints the local CDP address. Set the same values before using the CLI:

    $env:CDP_HTTP = 'http://127.0.0.1:9224'
    $env:BROWSER_BRIDGE_REQUIRE_INSTANCE = '1'
    $env:BROWSER_BRIDGE_EXPECT_PROFILE = "$env:LOCALAPPDATA\AgentBrowserBridge\profiles\Edge-default"
    $env:BROWSER_BRIDGE_EXPECT_PROXY = 'none'
    $env:BROWSER_BRIDGE_EXPECT_BROWSER = 'edge'
    npm run check
    npm run smoke

For Chrome, use port 9222, the Chrome-default profile, and chrome for BROWSER_BRIDGE_EXPECT_BROWSER.

check verifies the selected browser instance. smoke opens and closes a temporary about:blank page to check connection, unique selector wait, native click, Chinese input, DOM drag, Enter/Tab/Escape, select option, readback, captcha-image capture, user-auth wait, dedicated-tab lease, concurrent dual-task isolation, hybrid `@ref` snapshot, semantic locators (`role:`, `:text-is()`), and `diffSnapshots`. `npm test` covers concurrency, locator/snapshot/runner/learnings and automation contracts without opening the desktop GUI fixtures. Use `npm run test:desktop` only for the explicit isolated desktop check; it can take foreground focus.

Dedicated-profile smoke uses isolated `about:blank` pages only. Do not close the dedicated window after check/smoke.

## Browser support

| Browser | Connection | Sign-in state |
| --- | --- | --- |
| Microsoft Edge | Supported through local CDP on a dedicated profile | Dedicated profile by default; daily default profile is legacy and will prompt Allow |
| Google Chrome | Supported through local CDP | Separate dedicated profile |
| Chromium builds | Supported when their process is identifiable | Separate dedicated profile |
| Firefox / Safari | Not supported by this CDP bridge | Would need a separate Playwright/WebDriver connector |

## Safety

- The debug endpoint listens on 127.0.0.1 only.
- The bridge refuses an unexpected browser, port, profile, or proxy.
- Never attach to a normal daily browser profile unless the user explicitly asks again. Never copy cookies or commit profile data.
- Look up credentials in the local Obsidian password book. If missing, ask the user and write the entry there. Never print or save credentials in Git. Optional `captureUniquePng` is for reading a unique image, not for a third-party solver.
- New desktop integrations use `createDesktopClient` with explicit execution policy. The legacy PowerShell helpers need an explicit button name or exact window title, but do not inherit the new client's read-only or foreground checks. Never use them to bypass a policy refusal.
- A CDP debug port grants control of that dedicated browser to local software. Leave a user's existing window open; close it only when the user explicitly asks.
- This project does not bypass site controls, authentication, or approval rules.
