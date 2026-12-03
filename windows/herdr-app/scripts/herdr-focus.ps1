# Opens a herdr-focus:// link: shows that terminal in Herdr and pulses its pane's border green.
# The Windows copy of scripts/herdr-focus.sh (macOS).
#   herdr-focus.ps1 herdr-focus://<space-id>/<terminal>     e.g. herdr-focus://wsl/sp0123abcd/t40
# Windows runs this for a herdr-focus:// link (install-windows.sh registers it for the current
# user), for example the More row of an orchestrator report box. With omp in WSL, the space id
# has the app's machine prefix (`wsl/sp...`) and the terminal is hc's id (`t40`).
# Space ids change after a restart, so the terminal decides: a stale space id still finds it.
# The pulse: Herdr draws the focus border only on the focused pane, so for a few seconds this
# switches the layout's focus color between bright and dim green, then puts the file back as it was.
# It edits the layout file, not layout.set: that would also drop the layout's clicks (sizes).
# -Quiet: errors go to stderr only, with no message box.
param(
    [Parameter(Mandatory = $true)][string]$Link,
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
$Green = '#4ade80' # the t3-prs "ready to merge" frame
$Dim = '#4ade8033'
$Steps = 10        # 10 x 0.6 s: about 6 s
$exe = if ($env:HERDR_APP_EXE) { $env:HERDR_APP_EXE } else { Join-Path $env:LOCALAPPDATA 'Programs\herdr-app\herdr-app.exe' }
$appHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE '.config\herdr-app' }
$state = Join-Path $env:TEMP 'herdr-focus'

function Fail([string]$message) {
    if (-not $Quiet) { [void](New-Object -ComObject WScript.Shell).Popup($message, 6, 'Herdr focus', 48) }
    [Console]::Error.WriteLine("herdr-focus: $message")
    exit 1
}

function App([string[]]$arguments) {
    # Windows PowerShell turns a native program's stderr into errors, which 'Stop' would throw.
    $ErrorActionPreference = 'Continue'
    $out = & $exe @arguments 2>$null
    if ($LASTEXITCODE -ne 0) { throw "herdr-app $($arguments[0]) failed" }
    ($out | Out-String)
}

# The link is untrusted (an agent writes it): take only ids.
if ($Link -notmatch '^herdr-focus://(?<space>([A-Za-z0-9._-]+/)?sp[0-9a-f]+)/(?<terminal>t[0-9a-z]+)/?$') {
    Fail "Not a herdr-focus:// link with a space id and a terminal: $Link"
}
$space = $Matches.space
$terminal = $Matches.terminal

# Where the terminal is now: its space, tab and pane. The app names a remote machine's ids
# `<machine>/<id>`: in the link's space first, else in a space of the link's machine.
try { $ls = App @('ls') | ConvertFrom-Json } catch { Fail 'herdr-app ls failed: is Herdr open?' }
$machine = if ($space.Contains('/')) { $space.Substring(0, $space.LastIndexOf('/')) } else { $null }
$found = $null
foreach ($pass in 'space', 'machine') {
    foreach ($s in $ls.spaces) {
        if ($pass -eq 'space' -and $s.id -ne $space) { continue }
        if ($pass -eq 'machine' -and $s.machine -ne $machine) { continue }
        $id = if ($s.machine) { "$($s.machine)/$terminal" } else { $terminal }
        foreach ($tab in $s.tabs) {
            foreach ($t in $tab.terminals) {
                if ($t.terminal -eq $id -and -not $found) { $found = @{ space = $s.id; tab = $tab.id; pane = $t.pane } }
            }
        }
    }
    if ($found) { break }
}
if (-not $found) { Fail "Terminal $terminal is not open in Herdr" }
try {
    [void](App @('do', 'space.select', '--id', $found.space))
    [void](App @('do', 'tab.select', '--id', $found.tab))
    [void](App @('do', 'pane.focus', '--pane', $found.pane))
} catch { Fail "Could not show $terminal" }
# Bring the Herdr window to the front.
$window = Get-Process -Name herdr-app -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 -and $_.Path -eq $exe } | Select-Object -First 1
if ($window) { [void](New-Object -ComObject WScript.Shell).AppActivate($window.Id) }

# Pulse only a personal layout: Herdr replaces an edited shipped one (main, terminals, win98) at start.
$name = (App @('status') | ConvertFrom-Json).layout
if (-not $name -or ($name -in @('main', 'terminals', 'win98')) -or $name.Contains('/') -or $name.Contains('\') -or $name.StartsWith('.')) { exit 0 }
$dir = Join-Path $appHome 'layouts'
$file = Join-Path $dir "$name.json"
if (-not (Test-Path -LiteralPath $file)) { exit 0 }

[void](New-Item -ItemType Directory -Force -Path $state)
$pidFile = Join-Path $state 'pulse.pid'
$saved = Join-Path $state "$name.json"
$utf8 = New-Object Text.UTF8Encoding $false
# Replace the layout atomically, as Herdr does: a dot file it ignores, then a move over the file.
function Put([string]$text) {
    $tmp = Join-Path $dir ".$name.focus-tmp"
    [IO.File]::WriteAllText($tmp, $text, $utf8)
    Move-Item -LiteralPath $tmp -Destination $file -Force
}

# One pulse at a time. A new click stops the running pulse; its copy of the file then goes back.
# Only a pid that is still this script: a reused pid belongs to something else.
$old = if (Test-Path -LiteralPath $pidFile) { (Get-Content -LiteralPath $pidFile -Raw).Trim() } else { '' }
if ($old -match '^\d+$' -and [int]$old -ne $PID) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId = $old" -ErrorAction SilentlyContinue
    if ($p -and $p.CommandLine -like '*herdr-focus.ps1*') {
        Stop-Process -Id $old -Force -ErrorAction SilentlyContinue
        Wait-Process -Id $old -Timeout 5 -ErrorAction SilentlyContinue
    }
}
# A pulse that stopped without its cleanup left its copy: that copy is the real file.
if (Test-Path -LiteralPath $saved) { Put ([IO.File]::ReadAllText($saved, $utf8)) }
$original = [IO.File]::ReadAllText($file, $utf8)
[IO.File]::WriteAllText($saved, $original, $utf8)
[IO.File]::WriteAllText($pidFile, "$PID", $utf8)

# The panes' focus border: every block that shows the active tab's panes.
function Set-Focus($node, [string]$color) {
    if ($node -is [Array]) { foreach ($n in $node) { Set-Focus $n $color }; return }
    if ($node -isnot [Management.Automation.PSCustomObject]) { return }
    $pane = $node.content.pane
    if ($node.content.tab -eq 'active' -and $pane) {
        if (-not $pane.focus) { $pane | Add-Member -NotePropertyName focus -NotePropertyValue ([pscustomobject]@{ width = 2 }) }
        $pane.focus | Add-Member -NotePropertyName color -NotePropertyValue $color -Force
    }
    foreach ($p in $node.PSObject.Properties) { Set-Focus $p.Value $color }
}

try {
    for ($i = 0; $i -lt $Steps; $i++) {
        $layout = $original | ConvertFrom-Json
        Set-Focus $layout $(if ($i % 2 -eq 0) { $Green } else { $Dim })
        Put ($layout | ConvertTo-Json -Depth 100)
        Start-Sleep -Milliseconds 600
    }
} finally {
    Put $original
    Remove-Item -LiteralPath $saved -Force -ErrorAction SilentlyContinue
    if ((Test-Path -LiteralPath $pidFile) -and (Get-Content -LiteralPath $pidFile -Raw).Trim() -eq "$PID") {
        Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    }
}
