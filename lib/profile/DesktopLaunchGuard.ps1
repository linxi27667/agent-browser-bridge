# AgentBrowserBridge - Desktop and Job Object Launch Guard for Debug Browsers
# Pure read-only Win32 P/Invoke checks for both PowerShell 7 (pwsh) and Windows PowerShell 5.1.

if (-not ('AbbDesktopGuard' -as [type])) {
    $csharpSource = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class AbbDesktopGuard {
    private const int UOI_NAME = 2;
    private const int JobObjectExtendedLimitInformation = 9;

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentProcessId();

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool ProcessIdToSessionId(uint dwProcessId, out uint pSessionId);

    [DllImport("kernel32.dll")]
    public static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetProcessWindowStation();

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetThreadDesktop(uint dwThreadId);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool GetUserObjectInformationW(
        IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc lpfn, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(
        IntPtr hJob,
        int JobObjectInfoClass,
        out JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo,
        uint cbJobObjectInfoLength,
        out uint lpReturnLength);

    public static string GetUserObjectName(IntPtr handle) {
        if (handle == IntPtr.Zero) return string.Empty;
        uint needed = 0;
        StringBuilder sb = new StringBuilder(256);
        if (!GetUserObjectInformationW(handle, UOI_NAME, sb, (uint)(sb.Capacity * 2), out needed)) {
            return string.Empty;
        }
        return sb.ToString();
    }

    public static uint GetJobLimitFlags(out bool queryOk) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info;
        uint retLen;
        queryOk = QueryInformationJobObject(
            IntPtr.Zero,
            JobObjectExtendedLimitInformation,
            out info,
            (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)),
            out retLen);
        return queryOk ? info.BasicLimitInformation.LimitFlags : 0u;
    }

    public static int CountBrowserWindowsOnCurrentDesktop(uint targetPid) {
        IntPtr hDesk = GetThreadDesktop(GetCurrentThreadId());
        if (hDesk == IntPtr.Zero) return 0;
        int count = 0;
        EnumDesktopWindows(hDesk, delegate(IntPtr hWnd, IntPtr lParam) {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (pid == targetPid) {
                StringBuilder cls = new StringBuilder(128);
                GetClassNameW(hWnd, cls, cls.Capacity);
                if (cls.ToString() == "Chrome_WidgetWin_1" && IsWindowVisible(hWnd)) {
                    count++;
                }
            }
            return true;
        }, IntPtr.Zero);
        return count;
    }
}
'@
    Add-Type -TypeDefinition $csharpSource -Language CSharp
}

function Get-DesktopLaunchContext {
    [CmdletBinding()]
    param()

    $windowStation = [AbbDesktopGuard]::GetUserObjectName([AbbDesktopGuard]::GetProcessWindowStation())
    $desktopName = [AbbDesktopGuard]::GetUserObjectName([AbbDesktopGuard]::GetThreadDesktop([AbbDesktopGuard]::GetCurrentThreadId()))

    $sessionId = [uint32]0
    [void][AbbDesktopGuard]::ProcessIdToSessionId([AbbDesktopGuard]::GetCurrentProcessId(), [ref]$sessionId)
    $activeConsoleSessionId = [AbbDesktopGuard]::WTSGetActiveConsoleSessionId()

    $jobQueryOk = $false
    $jobLimitFlags = [AbbDesktopGuard]::GetJobLimitFlags([ref]$jobQueryOk)
    $isKillOnJobClose = $jobQueryOk -and (($jobLimitFlags -band 0x2000) -ne 0)
    $isBreakawayAllowed = (-not $jobQueryOk) -or (($jobLimitFlags -band 0x800) -ne 0) -or (($jobLimitFlags -band 0x1000) -ne 0)

    $isInteractiveDefaultDesktop = ($windowStation -ieq 'WinSta0') -and ($desktopName -ieq 'Default') -and ($sessionId -gt 0)
    $isConsoleSession = ($sessionId -gt 0) -and ($sessionId -eq $activeConsoleSessionId)

    return [PSCustomObject]@{
        WindowStation               = $windowStation
        DesktopName                 = $desktopName
        SessionId                   = [int]$sessionId
        ActiveConsoleSessionId      = [int]$activeConsoleSessionId
        JobQueryOk                  = [bool]$jobQueryOk
        JobLimitFlags               = [uint32]$jobLimitFlags
        IsKillOnJobClose            = [bool]$isKillOnJobClose
        IsBreakawayAllowed          = [bool]$isBreakawayAllowed
        IsInteractiveDefaultDesktop = [bool]$isInteractiveDefaultDesktop
        IsConsoleSession            = [bool]$isConsoleSession
    }
}

function Test-DesktopLaunchAllowed {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        $Context,
        [switch]$AllowHiddenDesktop
    )

    $reasons = New-Object System.Collections.Generic.List[string]
    if ([int]$Context.SessionId -eq 0) {
        $reasons.Add('non-interactive-session-0')
    }
    if (-not ($Context.WindowStation -ieq 'WinSta0' -and $Context.DesktopName -ieq 'Default')) {
        $reasons.Add("hidden-desktop:$($Context.WindowStation)\$($Context.DesktopName)")
    }
    if ([bool]$Context.IsKillOnJobClose -and -not [bool]$Context.IsBreakawayAllowed) {
        $reasons.Add('kill-on-job-close-without-breakaway')
    }

    $reasonArray = @($reasons.ToArray())
    if ($reasonArray.Count -eq 0) {
        return [PSCustomObject]@{
            Allowed      = $true
            OverrideUsed = $false
            ErrorCode    = $null
            Reasons      = @()
        }
    }
    if ($AllowHiddenDesktop) {
        return [PSCustomObject]@{
            Allowed      = $true
            OverrideUsed = $true
            ErrorCode    = $null
            Reasons      = $reasonArray
        }
    }
    return [PSCustomObject]@{
        Allowed      = $false
        OverrideUsed = $false
        ErrorCode    = 'ERR_HIDDEN_DESKTOP_LAUNCH'
        Reasons      = $reasonArray
    }
}

function Get-BrowserWindowCountOnCurrentDesktop {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [uint32]$ProcessId
    )

    return [int][AbbDesktopGuard]::CountBrowserWindowsOnCurrentDesktop($ProcessId)
}

function Get-ProcessAncestorChain {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [int]$ProcessId,
        [hashtable]$ProcessMap = $null,
        [int]$MaxDepth = 8
    )

    if ($null -eq $ProcessMap) {
        $ProcessMap = @{}
        foreach ($proc in (Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {
            $ProcessMap[[int]$proc.ProcessId] = $proc
        }
    }

    $chain = New-Object System.Collections.Generic.List[object]
    $visited = New-Object 'System.Collections.Generic.HashSet[int]'
    [void]$visited.Add($ProcessId)

    $self = $ProcessMap[$ProcessId]
    if ($null -eq $self) {
        return @()
    }

    $nextPid = [int]$self.ParentProcessId
    for ($depth = 0; $depth -lt $MaxDepth; $depth++) {
        if ($nextPid -le 0 -or $visited.Contains($nextPid)) {
            break
        }
        $parent = $ProcessMap[$nextPid]
        if ($null -eq $parent) {
            break
        }
        [void]$visited.Add($nextPid)
        $chain.Add([PSCustomObject]@{
            ProcessId       = [int]$parent.ProcessId
            ParentProcessId = [int]$parent.ParentProcessId
            Name            = [string]$parent.Name
            CommandLine     = [string]$parent.CommandLine
        })
        $nextPid = [int]$parent.ParentProcessId
    }

    return @($chain.ToArray())
}

function Test-BrowserMainProcessCommand {
    [CmdletBinding()]
    param(
        [AllowEmptyString()]
        [string]$CommandLine,
        [Parameter(Mandatory)]
        [string]$ProfileRoot
    )

    if ([string]::IsNullOrWhiteSpace($CommandLine)) {
        return $false
    }
    if ($CommandLine -match '(?:^|\s)--type=') {
        return $false
    }
    $normalized = $ProfileRoot.Trim().TrimEnd('\', '/')
    if ([string]::IsNullOrWhiteSpace($normalized)) {
        return $false
    }
    $escaped = [regex]::Escape($normalized)
    $pattern = '(?i)(?:^|[\s"=])' + $escaped + '(?:$|[\s"/\\])'
    return [regex]::IsMatch($CommandLine, $pattern)
}

function Test-ProcessGhostRisk {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [int]$ProcessId,
        [Parameter(Mandatory)]
        $Context,
        [int]$WindowCountOnCurrentDesktop = -1,
        $Ancestors = $null
    )

    if ($WindowCountOnCurrentDesktop -lt 0) {
        $WindowCountOnCurrentDesktop = Get-BrowserWindowCountOnCurrentDesktop -ProcessId ([uint32]$ProcessId)
    }
    if (-not $PSBoundParameters.ContainsKey('Ancestors') -or $null -eq $Ancestors) {
        $Ancestors = Get-ProcessAncestorChain -ProcessId $ProcessId
    }
    $ancestorArray = @($Ancestors)
    $ancestorNames = @($ancestorArray | ForEach-Object { [string]$_.Name } | Where-Object { $_ })

    $agentRegex = '^(language_server.*|antigravity.*|codex.*|claude.*|cursor-agent.*)$'
    $isGhost = $false
    $errorCode = $null
    $reason = $null

    if ((-not [bool]$Context.IsInteractiveDefaultDesktop) -and ($WindowCountOnCurrentDesktop -gt 0)) {
        $isGhost = $true
        $errorCode = 'ERR_CDP_GHOST_PROCESS'
        $reason = 'window-on-current-hidden-desktop'
    } elseif ([bool]$Context.IsInteractiveDefaultDesktop -and ($WindowCountOnCurrentDesktop -eq 0)) {
        $isGhost = $true
        $errorCode = 'ERR_CDP_GHOST_PROCESS'
        $reason = 'no-visible-window-on-default-desktop'
    } else {
        foreach ($name in $ancestorNames) {
            if ($name -imatch $agentRegex) {
                $isGhost = $true
                $errorCode = 'ERR_CDP_GHOST_PROCESS'
                $reason = 'launched-by-agent-subprocess'
                break
            }
        }
    }

    return [PSCustomObject]@{
        IsGhost                     = $isGhost
        ErrorCode                   = $errorCode
        Reason                      = $reason
        ProcessId                   = $ProcessId
        WindowCountOnCurrentDesktop = [int]$WindowCountOnCurrentDesktop
        AncestorNames               = $ancestorNames
    }
}

function Open-CdpNewTab {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [int]$Port,
        [Parameter(Mandatory)]
        [string]$Url,
        [switch]$Background,
        [int]$TimeoutSec = 5
    )

    $version = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec $TimeoutSec
    if (-not $version -or -not $version.webSocketDebuggerUrl) {
        throw "CDP browser websocket URL unavailable on http://127.0.0.1:$Port/json/version"
    }

    $ws = New-Object System.Net.WebSockets.ClientWebSocket
    $ws.Options.SetRequestHeader('Origin', 'http://agent-browser-bridge.invalid')
    $cts = New-Object System.Threading.CancellationTokenSource ([TimeSpan]::FromSeconds($TimeoutSec))
    try {
        $uri = [Uri]$version.webSocketDebuggerUrl
        $ws.ConnectAsync($uri, $cts.Token).GetAwaiter().GetResult()

        $targetParams = @{ url = $Url }
        if ($Background) {
            $targetParams.background = $true
        }
        $payloadObj = @{
            id     = 1
            method = 'Target.createTarget'
            params = $targetParams
        }
        $payloadJson = $payloadObj | ConvertTo-Json -Compress -Depth 4
        $sendBytes = [System.Text.Encoding]::UTF8.GetBytes($payloadJson)
        $sendSeg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(, $sendBytes)
        $ws.SendAsync($sendSeg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $cts.Token).GetAwaiter().GetResult()

        $ms = New-Object System.IO.MemoryStream
        $buf = New-Object byte[] 4096
        do {
            $recvSeg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(, $buf)
            $res = $ws.ReceiveAsync($recvSeg, $cts.Token).GetAwaiter().GetResult()
            if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
                break
            }
            if ($res.Count -gt 0) {
                $ms.Write($buf, 0, $res.Count)
            }
        } while (-not $res.EndOfMessage)

        $respText = [System.Text.Encoding]::UTF8.GetString($ms.ToArray())
        if ([string]::IsNullOrWhiteSpace($respText)) {
            throw 'Empty response from CDP Target.createTarget'
        }
        $resp = $respText | ConvertFrom-Json
        if ($resp.error) {
            throw "CDP Target.createTarget failed: $($resp.error.message)"
        }
        if (-not $resp.result -or -not $resp.result.targetId) {
            throw "CDP Target.createTarget returned no targetId: $respText"
        }
        return [string]$resp.result.targetId
    } finally {
        if ($ws.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
            try {
                $closeCts = New-Object System.Threading.CancellationTokenSource ([TimeSpan]::FromSeconds(1))
                $ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $closeCts.Token).GetAwaiter().GetResult()
                $closeCts.Dispose()
            } catch {
            }
        }
        $ws.Dispose()
        $cts.Dispose()
    }
}
