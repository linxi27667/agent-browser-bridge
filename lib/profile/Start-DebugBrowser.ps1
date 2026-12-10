<#
.SYNOPSIS
    启动专用调试浏览器。默认 Microsoft Edge，可选 Google Chrome。

.DESCRIPTION
    全部启动参数与端口默认值统一读取 launch-profiles.json（LaunchProfileSpec.ps1）。
    默认 Edge 端口 9224，Chrome 端口 9222；按 %LOCALAPPDATA%\AgentBrowserBridge\profiles\<Browser>-<Scene> 隔离。
    不接管日常默认 Profile，不复制 Cookie。已有同一 Profile 在跑则复用。
    内置隔离桌面（如 exebox-*）与 KILL_ON_JOB_CLOSE 作业守卫，防止在不可见桌面拉起幽灵浏览器锁死 Profile。

.PARAMETER Browser
    Edge（默认）或 Chrome。

.PARAMETER Scene
    场景标签，默认 default（如 K3Cloud、K3CloudAdmin、LCEDA、smoke）。

.PARAMETER Port
    CDP 端口。省略时 Edge 默认 9224，Chrome 默认 9222。

.PARAMETER CheckOnly
    仅只读检查当前调试浏览器状态、幽灵进程风险、桌面启动许可与桌面快捷方式合规性，不启动新进程。

.PARAMETER Json
    输出单行压缩 JSON 结果。

.PARAMETER AllowHiddenDesktop
    显式允许在非默认桌面或受限作业对象中继续启动（仅用于受控测试或显式调试）。

.PARAMETER Background
    当浏览器已运行且传了 -Url 时，在后台新开标签页不抢焦点。
#>
[CmdletBinding()]
param(
    [ValidateSet('Edge', 'Chrome')]
    [string]$Browser = 'Edge',
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$')]
    [string]$Scene = 'default',
    [ValidateRange(0, 65535)]
    [int]$Port = 0,
    [string]$ProfileRoot = '',
    [string]$ExecutablePath = '',
    [string]$Url = '',
    [switch]$CheckOnly,
    [switch]$Json,
    [switch]$AllowHiddenDesktop,
    [switch]$Background
)

$ErrorActionPreference = 'Stop'
if ($Port -gt 0 -and $Port -lt 1024) {
    throw 'Port must be between 1024 and 65535.'
}

. (Join-Path $PSScriptRoot 'DesktopLaunchGuard.ps1')
. (Join-Path $PSScriptRoot 'LaunchProfileSpec.ps1')

$defaults = Resolve-DebugProfileDefaults -Browser $Browser -Scene $Scene -Port $Port -ProfileRoot $ProfileRoot
$Port = $defaults.Port
$ProfileRoot = $defaults.ProfileRoot
$BindAddress = $defaults.BindAddress
$shortcutName = $defaults.ShortcutName
$ExecutablePath = Resolve-DebugBrowserExecutable -Browser $Browser -ExecutablePath $ExecutablePath

function Get-CommandFlag([string]$Command, [string]$Name) {
    $pattern = '(?:^|\s)' + [regex]::Escape($Name) + '=(?:"([^"]+)"|(\S+))'
    $match = [regex]::Match($Command, $pattern)
    if (-not $match.Success) { return $null }
    if ($match.Groups[1].Value) { return $match.Groups[1].Value }
    return $match.Groups[2].Value
}

function Test-CdpReady([int]$ListenPort) {
    try {
        $version = Invoke-RestMethod -Uri "http://127.0.0.1:$ListenPort/json/version" -TimeoutSec 2
        return [bool]$version.Browser
    } catch {
        return $false
    }
}

function Write-JsonResult([hashtable]$Payload) {
    Write-Output ($Payload | ConvertTo-Json -Compress -Depth 6)
}

$desktopCtx = Get-DesktopLaunchContext
$launchPolicy = Test-DesktopLaunchAllowed -Context $desktopCtx -AllowHiddenDesktop:$AllowHiddenDesktop

$desktopDir = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktopDir $shortcutName
$shortcutAudit = Get-ShortcutCompliance `
    -ShortcutPath $shortcutPath `
    -ExpectedExecutablePath $ExecutablePath `
    -Port $Port `
    -ProfileRoot $ProfileRoot `
    -BindAddress $BindAddress

$setupScriptPath = Join-Path $PSScriptRoot 'Setup-DebugShortcuts.ps1'
$recommendedSetupCommand = $null
if (-not $shortcutAudit.Exists) {
    $recommendedSetupCommand = "pwsh -NoProfile -File `"$setupScriptPath`" -Browser $Browser -Scene $Scene -Port $Port"
} elseif (-not $shortcutAudit.MatchesSpec) {
    $recommendedSetupCommand = "pwsh -NoProfile -File `"$setupScriptPath`" -Browser $Browser -Scene $Scene -Port $Port -Force"
}
$recommendedCommandLine = Format-DebugLaunchCommandLine `
    -ExecutablePath $ExecutablePath `
    -Port $Port `
    -ProfileRoot $ProfileRoot `
    -BindAddress $BindAddress

$processName = [System.IO.Path]::GetFileName($ExecutablePath)
$allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$procMap = @{}
foreach ($p in $allProcs) {
    $procMap[[int]$p.ProcessId] = $p
}

$running = @($allProcs | Where-Object {
    $_.Name -ieq $processName -and
    (Test-BrowserMainProcessCommand -CommandLine $_.CommandLine -ProfileRoot $ProfileRoot)
})

if ($running.Count -gt 0) {
    $mainPid = [int]$running[0].ProcessId
    $actualPort = [int](Get-CommandFlag $running[0].CommandLine '--remote-debugging-port')
    $ancestors = Get-ProcessAncestorChain -ProcessId $mainPid -ProcessMap $procMap
    $ghost = Test-ProcessGhostRisk -ProcessId $mainPid -Context $desktopCtx -Ancestors $ancestors

    if ($ghost.IsGhost -and -not $AllowHiddenDesktop) {
        $ghostMsg = "[ERR_CDP_GHOST_PROCESS] 检测到 $Browser 调试主进程 PID=$mainPid 为不可见或隔离幽灵进程 (reason=$($ghost.Reason))，正占用配置目录 $ProfileRoot。单实例锁会导致桌面双击 $shortcutName 也无法弹出窗口。恢复步骤：1) 结束幽灵进程 PID $mainPid；2) 请用户在真实桌面双击 $shortcutName 启动可见窗口后再接管。"
        if ($Json) {
            Write-JsonResult @{
                ok                      = $false
                status                  = 'ghost'
                errorCode               = 'ERR_CDP_GHOST_PROCESS'
                browser                 = $Browser
                port                    = $actualPort
                profileRoot             = $ProfileRoot
                scene                   = $Scene
                pid                     = $mainPid
                ghost                   = $ghost
                desktopContext          = $desktopCtx
                recommendedShortcut     = $shortcutName
                shortcutPath            = $shortcutPath
                shortcutExists          = $shortcutAudit.Exists
                shortcutMatchesSpec     = $shortcutAudit.MatchesSpec
                shortcutStatus          = $shortcutAudit.Status
                recommendedSetupCommand = $recommendedSetupCommand
                recommendedCommandLine  = $recommendedCommandLine
                message                 = $ghostMsg
            }
            exit 3
        }
        throw $ghostMsg
    }

    if (-not $actualPort) {
        $msg = '专用窗口已在运行，但读不到远程调试端口。请检查该窗口后重试。'
        if ($Json) {
            Write-JsonResult @{
                ok             = $false
                status         = 'error'
                errorCode      = 'ERR_CDP_PORT_MISSING'
                browser        = $Browser
                profileRoot    = $ProfileRoot
                scene          = $Scene
                pid            = $mainPid
                desktopContext = $desktopCtx
                message        = $msg
            }
            exit 4
        }
        throw $msg
    }
    if (-not (Test-CdpReady $actualPort)) {
        $msg = "专用窗口已在运行，但 http://127.0.0.1:$actualPort/json/version 未就绪。未关闭浏览器。"
        if ($Json) {
            Write-JsonResult @{
                ok             = $false
                status         = 'not-ready'
                errorCode      = 'ERR_CDP_NOT_READY'
                browser        = $Browser
                port           = $actualPort
                profileRoot    = $ProfileRoot
                scene          = $Scene
                pid            = $mainPid
                desktopContext = $desktopCtx
                message        = $msg
            }
            exit 4
        }
        throw $msg
    }

    $endpoint = "http://127.0.0.1:$actualPort"
    if ($CheckOnly) {
        if ($Json) {
            Write-JsonResult @{
                ok                      = $true
                status                  = 'running'
                browser                 = $Browser
                port                    = $actualPort
                endpoint                = $endpoint
                profileRoot             = $ProfileRoot
                scene                   = $Scene
                pid                     = $mainPid
                ghost                   = $ghost
                desktopContext          = $desktopCtx
                launchAllowed           = [bool]$launchPolicy.Allowed
                shortcutPath            = $shortcutPath
                shortcutExists          = $shortcutAudit.Exists
                shortcutMatchesSpec     = $shortcutAudit.MatchesSpec
                shortcutStatus          = $shortcutAudit.Status
                recommendedSetupCommand = $recommendedSetupCommand
                recommendedCommandLine  = $recommendedCommandLine
            }
            exit 0
        }
        Write-Host "$Browser 专用窗口正在运行且健康。"
        Write-Host "本地桥接：$endpoint"
        Write-Host "配置目录：$ProfileRoot"
        Write-Host "场景：$Scene"
        Write-Host "主进程 PID：$mainPid"
        exit 0
    }

    $openedTargetId = $null
    if ($Url) {
        $openedTargetId = Open-CdpNewTab -Port $actualPort -Url $Url -Background:$Background
    }

    if ($Json) {
        $res = @{
            ok             = $true
            status         = 'reused'
            browser        = $Browser
            port           = $actualPort
            endpoint       = $endpoint
            profileRoot    = $ProfileRoot
            scene          = $Scene
            pid            = $mainPid
            ghost          = $ghost
            desktopContext = $desktopCtx
        }
        if ($openedTargetId) {
            $res.openedTargetId = $openedTargetId
            $res.url = $Url
            $res.background = [bool]$Background
        }
        Write-JsonResult $res
        exit 0
    }

    Write-Host "$Browser 专用窗口已在运行，复用现有连接。"
    Write-Host "本地桥接：$endpoint"
    Write-Host "配置目录：$ProfileRoot"
    Write-Host "场景：$Scene"
    if ($openedTargetId) {
        Write-Host "已新开标签页 TargetId：$openedTargetId ($Url)"
    }
    exit 0
}

$listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
if ($listener) {
    $msg = "本地端口 $Port 已被占用。为避免连错浏览器，请换一个空闲端口。"
    if ($Json) {
        Write-JsonResult @{
            ok             = $false
            status         = 'port-in-use'
            errorCode      = 'ERR_PORT_IN_USE'
            browser        = $Browser
            port           = $Port
            profileRoot    = $ProfileRoot
            scene          = $Scene
            desktopContext = $desktopCtx
            message        = $msg
        }
        exit 4
    }
    throw $msg
}

if ($CheckOnly) {
    if ($Json) {
        Write-JsonResult @{
            ok                      = $false
            status                  = 'not-running'
            browser                 = $Browser
            port                    = $Port
            profileRoot             = $ProfileRoot
            scene                   = $Scene
            desktopContext          = $desktopCtx
            launchAllowed           = [bool]$launchPolicy.Allowed
            launchBlockReasons      = @($launchPolicy.Reasons)
            recommendedShortcut     = $shortcutName
            shortcutPath            = $shortcutPath
            shortcutExists          = $shortcutAudit.Exists
            shortcutMatchesSpec     = $shortcutAudit.MatchesSpec
            shortcutStatus          = $shortcutAudit.Status
            recommendedSetupCommand = $recommendedSetupCommand
            recommendedCommandLine  = $recommendedCommandLine
        }
        exit 2
    }
    Write-Host "$Browser 专用窗口未运行。"
    Write-Host "目标端口：$Port"
    Write-Host "配置目录：$ProfileRoot"
    Write-Host "当前桌面：$($desktopCtx.WindowStation)\$($desktopCtx.DesktopName) (Session=$($desktopCtx.SessionId), KillOnJobClose=$($desktopCtx.IsKillOnJobClose))"
    Write-Host "允许直接拉起：$($launchPolicy.Allowed)"
    Write-Host "桌面快捷方式：$shortcutPath (exists=$($shortcutAudit.Exists), status=$($shortcutAudit.Status))"
    if ($recommendedSetupCommand) {
        Write-Host "修复/创建快捷方式命令：$recommendedSetupCommand"
    }
    if (-not $launchPolicy.Allowed) {
        Write-Host "阻止原因：$($launchPolicy.Reasons -join ', ')"
        Write-Host "建议操作：请用户在真实桌面双击 $shortcutName"
    }
    exit 2
}

if (-not $launchPolicy.Allowed) {
    $reasonsText = $launchPolicy.Reasons -join ', '
    $setupHint = if ($recommendedSetupCommand) { " 若用户桌面尚无合规快捷方式，可先执行 $recommendedSetupCommand 生成标准 $shortcutName。" } else { '' }
    $blockMsg = "[ERR_HIDDEN_DESKTOP_LAUNCH] 拒绝在隔离/受限环境中直接拉起 $Browser (WindowStation=$($desktopCtx.WindowStation), DesktopName=$($desktopCtx.DesktopName), SessionId=$($desktopCtx.SessionId), KillOnJobClose=$($desktopCtx.IsKillOnJobClose), Reasons=$reasonsText)。在此环境中启动会导致窗口落入不可见桌面并通过 Chrome/Edge 单实例锁占用配置目录 $ProfileRoot（使用户双击桌面快捷方式也无法弹出窗口），且在作业关闭后被终止。严禁改用 Start-Process + IsDaemon 绕过；请由用户在真实桌面双击 $shortcutName 后再通过 http://127.0.0.1:$Port 接管。$setupHint"
    if ($Json) {
        Write-JsonResult @{
            ok                      = $false
            status                  = 'blocked-hidden-desktop'
            errorCode               = 'ERR_HIDDEN_DESKTOP_LAUNCH'
            browser                 = $Browser
            port                    = $Port
            profileRoot             = $ProfileRoot
            scene                   = $Scene
            desktopContext          = $desktopCtx
            launchBlockReasons      = @($launchPolicy.Reasons)
            recommendedShortcut     = $shortcutName
            shortcutPath            = $shortcutPath
            shortcutExists          = $shortcutAudit.Exists
            shortcutMatchesSpec     = $shortcutAudit.MatchesSpec
            shortcutStatus          = $shortcutAudit.Status
            recommendedSetupCommand = $recommendedSetupCommand
            recommendedCommandLine  = $recommendedCommandLine
            message                 = $blockMsg
        }
        exit 4
    }
    throw $blockMsg
}

if ($launchPolicy.OverrideUsed) {
    Write-Warning "[ALLOW_HIDDEN_DESKTOP] 已显式启用 -AllowHiddenDesktop 绕过桌面/作业守卫（Reasons=$($launchPolicy.Reasons -join ', ')）。"
}

New-Item -ItemType Directory -Path $ProfileRoot -Force | Out-Null
$arguments = Build-DebugBrowserArguments -Port $Port -ProfileRoot $ProfileRoot -BindAddress $BindAddress -Url $Url

$process = Start-Process -FilePath $ExecutablePath -ArgumentList $arguments -PassThru
$endpoint = "http://127.0.0.1:$Port"
$ready = $false
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    Start-Sleep -Milliseconds 500
    try {
        $version = Invoke-RestMethod -Uri "$endpoint/json/version" -TimeoutSec 2
        if ($version.Browser) {
            $ready = $true
            break
        }
    } catch {
        if ($process.HasExited) { break }
    }
}
if (-not $ready) {
    $msg = "$Browser 已启动，但本地桥接端口未就绪。未关闭浏览器；请检查该窗口后重试。"
    if ($Json) {
        Write-JsonResult @{
            ok             = $false
            status         = 'start-timeout'
            errorCode      = 'ERR_CDP_START_TIMEOUT'
            browser        = $Browser
            port           = $Port
            endpoint       = $endpoint
            profileRoot    = $ProfileRoot
            scene          = $Scene
            pid            = $process.Id
            desktopContext = $desktopCtx
            message        = $msg
        }
        exit 4
    }
    throw $msg
}

if ($Json) {
    Write-JsonResult @{
        ok             = $true
        status         = 'started'
        browser        = $Browser
        port           = $Port
        endpoint       = $endpoint
        profileRoot    = $ProfileRoot
        scene          = $Scene
        pid            = $process.Id
        desktopContext = $desktopCtx
    }
    exit 0
}

Write-Host "$Browser 专用窗口已启动。"
Write-Host "本地桥接：$endpoint"
Write-Host "配置目录：$ProfileRoot"
Write-Host "场景：$Scene"
Write-Host '登录先查 Obsidian 密码簿，在此窗口登录一次即可复用。'
Write-Host '不要把该配置目录提交到 Git。'
