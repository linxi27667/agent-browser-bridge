const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const GUARD_SCRIPT = path.join(ROOT, 'lib', 'profile', 'DesktopLaunchGuard.ps1');
const SPEC_JSON = path.join(ROOT, 'lib', 'profile', 'launch-profiles.json');
const SPEC_SCRIPT = path.join(ROOT, 'lib', 'profile', 'LaunchProfileSpec.ps1');
const SETUP_SCRIPT = path.join(ROOT, 'lib', 'profile', 'Setup-DebugShortcuts.ps1');
const BROWSER_SCRIPT = path.join(ROOT, 'lib', 'profile', 'Start-DebugBrowser.ps1');

const isWindows = process.platform === 'win32';

function runPwshJson(body) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `. '${GUARD_SCRIPT.replace(/'/g, "''")}'`,
    `. '${SPEC_SCRIPT.replace(/'/g, "''")}'`,
    body,
  ].join('\n');
  const out = execFileSync('pwsh', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  return JSON.parse(out.trim());
}

function runScript(scriptPath, args) {
  const res = spawnSync('pwsh', ['-NoProfile', '-File', scriptPath, ...args], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  });
  return {
    status: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    error: res.error || null,
  };
}

test('DesktopLaunchGuard policy checks enforce interactive WinSta0\\Default and breakaway', { skip: !isWindows }, () => {
  const results = runPwshJson(`
    $cInteractive = [PSCustomObject]@{ WindowStation='WinSta0'; DesktopName='Default'; SessionId=1; IsKillOnJobClose=$false; IsBreakawayAllowed=$true; IsInteractiveDefaultDesktop=$true }
    $cExebox      = [PSCustomObject]@{ WindowStation='WinSta0'; DesktopName='exebox-TEST123'; SessionId=1; IsKillOnJobClose=$false; IsBreakawayAllowed=$true; IsInteractiveDefaultDesktop=$false }
    $cSession0    = [PSCustomObject]@{ WindowStation='Service-0x0-3e7$'; DesktopName='Default'; SessionId=0; IsKillOnJobClose=$false; IsBreakawayAllowed=$true; IsInteractiveDefaultDesktop=$false }
    $cJobKill     = [PSCustomObject]@{ WindowStation='WinSta0'; DesktopName='Default'; SessionId=1; IsKillOnJobClose=$true; IsBreakawayAllowed=$false; IsInteractiveDefaultDesktop=$true }

    [PSCustomObject]@{
      interactive    = Test-DesktopLaunchAllowed -Context $cInteractive
      exebox         = Test-DesktopLaunchAllowed -Context $cExebox
      session0       = Test-DesktopLaunchAllowed -Context $cSession0
      jobKill        = Test-DesktopLaunchAllowed -Context $cJobKill
      exeboxOverride = Test-DesktopLaunchAllowed -Context $cExebox -AllowHiddenDesktop
    } | ConvertTo-Json -Compress -Depth 5
  `);

  assert.equal(results.interactive.Allowed, true);
  assert.equal(results.interactive.OverrideUsed, false);
  assert.equal(results.interactive.ErrorCode, null);

  assert.equal(results.exebox.Allowed, false);
  assert.equal(results.exebox.ErrorCode, 'ERR_HIDDEN_DESKTOP_LAUNCH');
  assert.ok(results.exebox.Reasons.includes('hidden-desktop:WinSta0\\exebox-TEST123'));

  assert.equal(results.session0.Allowed, false);
  assert.equal(results.session0.ErrorCode, 'ERR_HIDDEN_DESKTOP_LAUNCH');
  assert.ok(results.session0.Reasons.includes('non-interactive-session-0'));

  assert.equal(results.jobKill.Allowed, false);
  assert.equal(results.jobKill.ErrorCode, 'ERR_HIDDEN_DESKTOP_LAUNCH');
  assert.ok(results.jobKill.Reasons.includes('kill-on-job-close-without-breakaway'));

  assert.equal(results.exeboxOverride.Allowed, true);
  assert.equal(results.exeboxOverride.OverrideUsed, true);
  assert.equal(results.exeboxOverride.ErrorCode, null);
});

test('DesktopLaunchGuard ghost risk detection covers hidden desktop, missing default window, and agent ancestors', { skip: !isWindows }, () => {
  const results = runPwshJson(`
    $hiddenCtx  = [PSCustomObject]@{ IsInteractiveDefaultDesktop = $false }
    $defaultCtx = [PSCustomObject]@{ IsInteractiveDefaultDesktop = $true }
    $agentAnc   = @([PSCustomObject]@{ Name = 'pwsh.exe' }, [PSCustomObject]@{ Name = 'language_server_windows_x64.exe' })
    $userAnc    = @([PSCustomObject]@{ Name = 'explorer.exe' })

    [PSCustomObject]@{
      hiddenVisible   = Test-ProcessGhostRisk -ProcessId 1001 -Context $hiddenCtx  -WindowCountOnCurrentDesktop 1 -Ancestors $userAnc
      defaultNoWindow = Test-ProcessGhostRisk -ProcessId 1002 -Context $defaultCtx -WindowCountOnCurrentDesktop 0 -Ancestors $userAnc
      agentLaunched   = Test-ProcessGhostRisk -ProcessId 1003 -Context $hiddenCtx  -WindowCountOnCurrentDesktop 0 -Ancestors $agentAnc
      healthyUser     = Test-ProcessGhostRisk -ProcessId 1004 -Context $hiddenCtx  -WindowCountOnCurrentDesktop 0 -Ancestors $userAnc
    } | ConvertTo-Json -Compress -Depth 5
  `);

  assert.equal(results.hiddenVisible.IsGhost, true);
  assert.equal(results.hiddenVisible.ErrorCode, 'ERR_CDP_GHOST_PROCESS');
  assert.equal(results.hiddenVisible.Reason, 'window-on-current-hidden-desktop');

  assert.equal(results.defaultNoWindow.IsGhost, true);
  assert.equal(results.defaultNoWindow.ErrorCode, 'ERR_CDP_GHOST_PROCESS');
  assert.equal(results.defaultNoWindow.Reason, 'no-visible-window-on-default-desktop');

  assert.equal(results.agentLaunched.IsGhost, true);
  assert.equal(results.agentLaunched.ErrorCode, 'ERR_CDP_GHOST_PROCESS');
  assert.equal(results.agentLaunched.Reason, 'launched-by-agent-subprocess');

  assert.equal(results.healthyUser.IsGhost, false);
  assert.equal(results.healthyUser.ErrorCode, null);
  assert.equal(results.healthyUser.Reason, null);
});

test('DesktopLaunchGuard Test-BrowserMainProcessCommand isolates main browser processes from subprocesses and sibling profiles', { skip: !isWindows }, () => {
  const results = runPwshJson(`
    $p = 'C:\\Users\\test\\AppData\\Local\\AgentBrowserBridge\\profiles\\Edge-K3Cloud'
    [PSCustomObject]@{
      mainQuoted   = Test-BrowserMainProcessCommand -CommandLine ('"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --remote-debugging-port=9224 --user-data-dir="' + $p + '"') -ProfileRoot $p
      crashpad     = Test-BrowserMainProcessCommand -CommandLine ('"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --type=crashpad-handler "--user-data-dir=' + $p + '"') -ProfileRoot $p
      renderer     = Test-BrowserMainProcessCommand -CommandLine ('"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --type=renderer "--user-data-dir=' + $p + '"') -ProfileRoot $p
      otherProfile = Test-BrowserMainProcessCommand -CommandLine '"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --remote-debugging-port=9224 --user-data-dir="C:\\OtherProfile"' -ProfileRoot $p
      sibling      = Test-BrowserMainProcessCommand -CommandLine ('"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --remote-debugging-port=9232 --user-data-dir="' + $p + 'Admin"') -ProfileRoot $p
    } | ConvertTo-Json -Compress
  `);

  assert.equal(results.mainQuoted, true);
  assert.equal(results.crashpad, false);
  assert.equal(results.renderer, false);
  assert.equal(results.otherProfile, false);
  assert.equal(results.sibling, false);
});

test('Canonical launch-profiles.json and LaunchProfileSpec emit standard ABB flags, reject daily profiles, and isolate scenes', { skip: !isWindows }, () => {
  const spec = JSON.parse(fs.readFileSync(SPEC_JSON, 'utf8'));
  assert.equal(spec.schemaVersion, 1);
  assert.equal(spec.bindAddress, '127.0.0.1');
  assert.equal(spec.browsers.Edge.defaultPort, 9224);
  assert.equal(spec.browsers.Edge.shortcutName, 'EdgeDebug.lnk');
  assert.equal(spec.browsers.Chrome.defaultPort, 9222);
  assert.equal(spec.browsers.Chrome.shortcutName, 'ChromeDebug.lnk');
  assert.ok(spec.commonFlags.includes('--remote-allow-origins=http://agent-browser-bridge.invalid'));
  assert.ok(spec.commonFlags.includes('--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,msEdgeSleepingTabs'));

  const res = runPwshJson(`
    $edgeDef   = Resolve-DebugProfileDefaults -Browser Edge -Scene default
    $edgeK3    = Resolve-DebugProfileDefaults -Browser Edge -Scene K3Cloud
    $chromeDef = Resolve-DebugProfileDefaults -Browser Chrome -Scene default
    $edgeArgs  = Build-DebugBrowserArguments -Port $edgeK3.Port -ProfileRoot $edgeK3.ProfileRoot -BindAddress $edgeK3.BindAddress
    $dailyBlocked = $false
    try {
      [void](Assert-NotDailyBrowserProfile -ProfileRoot (Join-Path $env:LOCALAPPDATA 'Microsoft\\Edge\\User Data'))
    } catch {
      $dailyBlocked = $true
    }
    [PSCustomObject]@{
      edgeDef      = $edgeDef
      edgeK3       = $edgeK3
      chromeDef    = $chromeDef
      edgeArgs     = $edgeArgs
      dailyBlocked = $dailyBlocked
      expectedEdgeDefault = (Join-Path $env:LOCALAPPDATA 'AgentBrowserBridge\\profiles\\Edge-default')
      expectedEdgeK3      = (Join-Path $env:LOCALAPPDATA 'AgentBrowserBridge\\profiles\\Edge-K3Cloud')
    } | ConvertTo-Json -Compress -Depth 5
  `);

  assert.equal(res.edgeDef.Port, 9224);
  assert.equal(res.edgeDef.ProfileRoot, res.expectedEdgeDefault);
  assert.equal(res.edgeK3.Port, 9224);
  assert.equal(res.edgeK3.ProfileRoot, res.expectedEdgeK3);
  assert.equal(res.chromeDef.Port, 9222);
  assert.equal(res.dailyBlocked, true);

  assert.ok(res.edgeArgs.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(res.edgeArgs.includes('--remote-debugging-port=9224'));
  assert.ok(res.edgeArgs.includes('--remote-allow-origins=http://agent-browser-bridge.invalid'));
  for (const flag of spec.commonFlags) {
    assert.ok(res.edgeArgs.includes(flag), `Missing canonical flag: ${flag}`);
  }
  for (const forbidden of spec.forbiddenDefaultFlags) {
    assert.equal(
      res.edgeArgs.some((a) => a.toLowerCase().startsWith(forbidden.toLowerCase())),
      false,
      `Forbidden flag leaked: ${forbidden}`
    );
  }
});

test('Setup-DebugShortcuts creates, audits, protects, and repairs .lnk shortcuts in temp DesktopDir', { skip: !isWindows }, (t) => {
  const tempDesktop = fs.mkdtempSync(path.join(os.tmpdir(), 'abb-shortcut-test-'));
  t.after(() => {
    try { fs.rmSync(tempDesktop, { recursive: true, force: true }); } catch {}
  });

  const missingCheck = runScript(SETUP_SCRIPT, ['-Browser', 'Edge', '-Scene', 'K3Cloud', '-DesktopDir', tempDesktop, '-CheckOnly', '-Json']);
  assert.equal(missingCheck.status, 2);
  assert.equal(JSON.parse(missingCheck.stdout).items[0].status, 'missing');

  const createRes = runScript(SETUP_SCRIPT, ['-Browser', 'Edge', '-Scene', 'K3Cloud', '-DesktopDir', tempDesktop, '-Json']);
  assert.equal(createRes.status, 0, createRes.stderr);
  const createJson = JSON.parse(createRes.stdout);
  assert.equal(createJson.items[0].action, 'created');
  assert.equal(createJson.items[0].status, 'up-to-date');

  const lnkPath = path.join(tempDesktop, 'EdgeDebug.lnk');
  assert.equal(fs.existsSync(lnkPath), true);

  execFileSync('pwsh', ['-NoProfile', '-Command', `
    $sh = New-Object -ComObject WScript.Shell
    $sc = $sh.CreateShortcut(${JSON.stringify(lnkPath)})
    $sc.Arguments = '--remote-debugging-port=9224 --user-data-dir="C:\\OtherProfile"'
    $sc.Save()
  `], { encoding: 'utf8', windowsHide: true });

  const driftCheck = runScript(SETUP_SCRIPT, ['-Browser', 'Edge', '-Scene', 'K3Cloud', '-DesktopDir', tempDesktop, '-CheckOnly', '-Json']);
  assert.equal(driftCheck.status, 3);
  const driftJson = JSON.parse(driftCheck.stdout);
  assert.equal(driftJson.items[0].status, 'drifted');
  assert.ok(driftJson.items[0].missingFlags.includes('--remote-debugging-address=127.0.0.1'));

  const skipDrift = runScript(SETUP_SCRIPT, ['-Browser', 'Edge', '-Scene', 'K3Cloud', '-DesktopDir', tempDesktop, '-Json']);
  assert.equal(skipDrift.status, 3);
  assert.equal(JSON.parse(skipDrift.stdout).items[0].action, 'skipped-drifted');

  const repaired = runScript(SETUP_SCRIPT, ['-Browser', 'Edge', '-Scene', 'K3Cloud', '-DesktopDir', tempDesktop, '-Force', '-Json']);
  assert.equal(repaired.status, 0);
  assert.equal(JSON.parse(repaired.stdout).items[0].action, 'repaired');
});

test('PowerShell 7 and Windows PowerShell 5.1 both parse all launcher and setup scripts cleanly', { skip: !isWindows }, () => {
  const files = [GUARD_SCRIPT, SPEC_SCRIPT, SETUP_SCRIPT, BROWSER_SCRIPT];
  const parseCmd = [
    '$files = @(' + files.map((f) => `'${f.replace(/'/g, "''")}'`).join(', ') + ')',
    'foreach ($f in $files) {',
    '  $tokens = $null; $errors = $null',
    '  [void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$tokens, [ref]$errors)',
    '  if ($errors -and $errors.Count -gt 0) { throw ("Parse error in " + $f + ": " + ($errors | Out-String)) }',
    '}',
    'Write-Output "PARSE_OK"',
  ].join('\n');

  for (const shell of ['pwsh', 'powershell.exe']) {
    const out = execFileSync(shell, ['-NoProfile', '-Command', parseCmd], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.match(out, /PARSE_OK/, `${shell} failed to parse launcher scripts`);
  }
});

test('Start-DebugBrowser -CheckOnly -Json and hidden-desktop fail-fast guard behave safely', { skip: !isWindows }, (t) => {
  const tempProfile = path.join(os.tmpdir(), `abb-guard-test-${process.pid}-${Date.now()}`);
  t.after(() => {
    try { fs.rmSync(tempProfile, { recursive: true, force: true }); } catch {}
  });

  const checkRes = runScript(BROWSER_SCRIPT, [
    '-Browser', 'Edge',
    '-Port', '19224',
    '-ProfileRoot', tempProfile,
    '-CheckOnly',
    '-Json',
  ]);
  assert.equal(checkRes.status, 2, `Expected exit 2 for not-running check, got ${checkRes.status}: ${checkRes.stderr}`);
  const checkJson = JSON.parse(checkRes.stdout);
  assert.equal(checkJson.ok, false);
  assert.equal(checkJson.status, 'not-running');
  assert.equal(typeof checkJson.desktopContext.WindowStation, 'string');
  assert.equal(typeof checkJson.desktopContext.DesktopName, 'string');
  assert.equal(typeof checkJson.desktopContext.IsKillOnJobClose, 'boolean');
  assert.match(checkJson.recommendedCommandLine, /--remote-debugging-address=127\.0\.0\.1/);
  assert.match(checkJson.recommendedCommandLine, /--remote-debugging-port=19224/);
  assert.equal(fs.existsSync(tempProfile), false, 'CheckOnly must not create ProfileRoot');

  if (!checkJson.desktopContext.IsInteractiveDefaultDesktop || (checkJson.desktopContext.IsKillOnJobClose && !checkJson.desktopContext.IsBreakawayAllowed)) {
    const launchRes = runScript(BROWSER_SCRIPT, [
      '-Browser', 'Edge',
      '-Port', '19224',
      '-ProfileRoot', tempProfile,
      '-Json',
    ]);
    assert.equal(launchRes.status, 4, `Expected exit 4 for blocked launch, got ${launchRes.status}: ${launchRes.stderr}`);
    const launchJson = JSON.parse(launchRes.stdout);
    assert.equal(launchJson.ok, false);
    assert.equal(launchJson.status, 'blocked-hidden-desktop');
    assert.equal(launchJson.errorCode, 'ERR_HIDDEN_DESKTOP_LAUNCH');
    assert.equal(fs.existsSync(tempProfile), false, 'Blocked launch must not create ProfileRoot or spawn browser');
  }
});
