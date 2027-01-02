#requires -Version 5.1
<#
.SYNOPSIS
  Token Gateway 的 Windows 零依赖托盘控制器（046 R3）。

.DESCRIPTION
  只依赖 Windows PowerShell 5.1 自带的 .NET Framework（WinForms / Drawing），
  不引入任何外部 npm 包或第三方工具。

  - 单实例互斥（Global\TokenGateway-Local-Tray），重复启动静默退出；
  - 无黑框拉起 node src/index.js，stdout/stderr 追加写入 <DataDir>\logs\gateway.log，
    日志超过 2MB 时截断并保留末尾 2000 行；
  - 内置绘制状态圆点图标：在线绿色、启动中黄色、离线/异常红色；
  - 每 5 秒检查子进程存活 + GET http://<host>:<port>/health（超时 3 秒）；
    子进程异常退出且端口未监听时自动拉起，连续崩溃超过 5 次后改为 30 秒重试；
  - 右键菜单：状态 / 打开管理台 / 打开数据目录 / 查看日志 / 重启服务 /
    开机自启（当前用户登录计划任务 TokenGateway-Tray）/ 退出。

.PARAMETER DataDir
  数据目录（对应环境变量 CBG_DATA_DIR）。默认 D:\aifanzhongli\tokengateway-data。

.PARAMETER Port
  监听端口（对应环境变量 CBG_PORT）。默认 18327。

.PARAMETER HostAddr
  监听地址（对应环境变量 CBG_HOST）。默认 127.0.0.1。

.PARAMETER NodeExe
  node.exe 路径。默认依次取环境变量 CBG_NODE_EXE、D:\Dev\tools\node\node.exe、PATH 中的 node。

.PARAMETER HealthIntervalSeconds
  健康检查间隔（秒），默认 5。

.PARAMETER NoStart
  只起托盘界面，不自动拉起网关（排障用）。

.PARAMETER RegisterAutostart
  注册当前用户开机自启计划任务后退出（不进入托盘消息循环）。

.PARAMETER UnregisterAutostart
  注销当前用户开机自启计划任务后退出（不进入托盘消息循环）。

.EXAMPLE
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\win\tray.ps1

.EXAMPLE
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\win\tray.ps1 -RegisterAutostart
#>
param(
  [string]$DataDir = '',
  [int]$Port = 0,
  [string]$HostAddr = '',
  [string]$NodeExe = '',
  [int]$HealthIntervalSeconds = 5,
  [switch]$NoStart,
  [switch]$RegisterAutostart,
  [switch]$UnregisterAutostart
)

$ErrorActionPreference = 'Stop'

# ── 常量（上游改协议或改端口约定时只改这里）──────────────────
$RepoRoot            = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$GatewayEntry        = Join-Path $RepoRoot 'src\index.js'
$TrayLauncher        = Join-Path $PSScriptRoot 'start-tray.vbs'
$MutexName           = 'Global\TokenGateway-Local-Tray'
$FallbackMutexName   = 'Local\TokenGateway-Local-Tray'
$TrayTaskName        = 'TokenGateway-Tray'
$LogMaxBytes         = 2MB
$LogKeepLines        = 2000
$TrayLogMaxBytes     = 512KB
$TrayLogKeepLines    = 500
$CrashFastRestarts   = 5
$CrashBackoffSeconds = 30
$HealthyResetSeconds = 60
$HealthTimeoutMs     = 3000
$PortProbeTimeoutMs  = 500
$DefaultDataDir      = 'D:\aifanzhongli\tokengateway-data'
$DefaultPort         = 18327
$DefaultHostAddr     = '127.0.0.1'
$DefaultNodePath     = 'D:\Dev\tools\node\node.exe'

# ── 参数默认值与环境变量覆盖 ────────────────────────────────
if ($DataDir -eq '') {
  if ($env:CBG_DATA_DIR) { $DataDir = $env:CBG_DATA_DIR } else { $DataDir = $DefaultDataDir }
}
$DataDir = [System.IO.Path]::GetFullPath($DataDir)

if ($Port -le 0) {
  $envPort = 0
  if ($env:CBG_PORT -and [int]::TryParse([string]$env:CBG_PORT, [ref]$envPort) -and $envPort -gt 0 -and $envPort -lt 65536) {
    $Port = $envPort
  } else {
    $Port = $DefaultPort
  }
}
if ($Port -lt 1 -or $Port -gt 65535) { throw "端口不合法：$Port（需在 1-65535）" }

if ($HostAddr -eq '') {
  if ($env:CBG_HOST) { $HostAddr = $env:CBG_HOST } else { $HostAddr = $DefaultHostAddr }
}
if ($HealthIntervalSeconds -lt 1 -or $HealthIntervalSeconds -gt 3600) { $HealthIntervalSeconds = 5 }

# 监听 0.0.0.0 / :: 时本机探活走回环地址
$ProbeHost = $HostAddr
if ($ProbeHost -eq '0.0.0.0' -or $ProbeHost -eq '::' -or $ProbeHost -eq '*') { $ProbeHost = '127.0.0.1' }

$LogDir      = Join-Path $DataDir 'logs'
$LogFile     = Join-Path $LogDir 'gateway.log'
$TrayLogFile = Join-Path $LogDir 'tray.log'
$Utf8NoBom   = New-Object System.Text.UTF8Encoding -ArgumentList $false

# ── 运行期状态（事件处理器里统一读写 $script:St，避免闭包作用域歧义）──
$script:St = @{
  Mutex          = $null
  MutexCreated   = $false
  Proc           = $null
  Pumps          = @()
  LogStream      = $null
  LogQueue       = New-Object 'System.Collections.Concurrent.ConcurrentQueue[string]'
  Timer          = $null
  NotifyIcon     = $null
  Menu           = $null
  StatusItem     = $null
  AutoItem       = $null
  BoldFont       = $null
  IconCache      = @{}
  HasDestroyIcon = $false
  Stopping       = $false
  AutoBusy       = $false
  Crashes        = 0
  NeedRestart    = $false
  NextRestartAt  = $null
  LastStart      = (Get-Date)
  HealthOk       = $false
  LastUiState    = ''
  LastTooltip    = ''
  NodeExeCache   = ''
}

# ── 基础工具 ────────────────────────────────────────────────
function Ensure-Dir {
  param([string]$Path)
  if ($Path -and -not [System.IO.Directory]::Exists($Path)) {
    [void][System.IO.Directory]::CreateDirectory($Path)
  }
}

function Write-TrayLog {
  param([string]$Message)
  try {
    $line = '{0} [tray] {1}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Message
    Ensure-Dir -Path $LogDir
    [System.IO.File]::AppendAllText($TrayLogFile, $line + "`r`n", $Utf8NoBom)
  } catch { }
}

function Read-TailLines {
  param([string]$Path, [int]$KeepLines = 2000)
  $window = [long]4194304
  $buffer = $null
  $read = 0
  $start = [long]0
  $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
  try {
    $length = $stream.Length
    $start = [Math]::Max([long]0, $length - $window)
    $size = [int]($length - $start)
    if ($size -le 0) { return @() }
    [void]$stream.Seek($start, [System.IO.SeekOrigin]::Begin)
    $buffer = New-Object byte[] $size
    while ($read -lt $size) {
      $n = $stream.Read($buffer, $read, $size - $read)
      if ($n -le 0) { break }
      $read += $n
    }
  } finally {
    $stream.Dispose()
  }
  $text = $Utf8NoBom.GetString($buffer, 0, $read)
  $lines = New-Object 'System.Collections.Generic.List[string]'
  foreach ($part in ($text -split "`r?`n")) { $lines.Add([string]$part) }
  # start>0 时第一行可能是半截（多字节/行中间截断），丢掉
  if ($start -gt 0 -and $lines.Count -gt 0) { $lines.RemoveAt(0) }
  if ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq '') { $lines.RemoveAt($lines.Count - 1) }
  if ($lines.Count -gt $KeepLines) { return $lines.GetRange($lines.Count - $KeepLines, $KeepLines).ToArray() }
  return $lines.ToArray()
}

function Limit-LogFile {
  param([string]$Path, [long]$MaxBytes = 2097152, [int]$KeepLines = 2000)
  if (-not [System.IO.File]::Exists($Path)) { return }
  $info = New-Object System.IO.FileInfo -ArgumentList $Path
  if ($info.Length -le $MaxBytes) { return }
  $tail = @(Read-TailLines -Path $Path -KeepLines $KeepLines)
  [System.IO.File]::WriteAllLines($Path, [string[]]$tail, $Utf8NoBom)
}

# ── 网关日志写入（stdout/stderr → <DataDir>\logs\gateway.log）─────
function Close-LogWriter {
  if ($script:St.LogStream -ne $null) {
    try { $script:St.LogStream.Flush(); $script:St.LogStream.Dispose() } catch { }
    $script:St.LogStream = $null
  }
}

function Open-LogWriter {
  Close-LogWriter
  Ensure-Dir -Path $LogDir
  try { Limit-LogFile -Path $LogFile -MaxBytes $LogMaxBytes -KeepLines $LogKeepLines } catch { Write-TrayLog ('截断 gateway.log 失败（忽略）：' + $_.Exception.Message) }
  try {
    $script:St.LogStream = [System.IO.File]::Open($LogFile, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
  } catch {
    $script:St.LogStream = $null
    Write-TrayLog ('打开 gateway.log 失败：' + $_.Exception.Message)
  }
}

function Drain-LogQueue {
  $line = $null
  $wrote = 0
  while ($script:St.LogQueue.TryDequeue([ref]$line)) {
    if ($script:St.LogStream -ne $null) {
      try {
        $bytes = $Utf8NoBom.GetBytes($line + "`r`n")
        $script:St.LogStream.Write($bytes, 0, $bytes.Length)
        $wrote++
      } catch { }
    }
  }
  if ($wrote -gt 0 -and $script:St.LogStream -ne $null) {
    try { $script:St.LogStream.Flush() } catch { }
  }
}

function Stop-LogPumps {
  $pumps = @($script:St.Pumps)
  $script:St.Pumps = @()
  foreach ($entry in $pumps) {
    if ($null -eq $entry) { continue }
    try {
      if (-not $entry.Async.IsCompleted) { [void]$entry.Async.AsyncWaitHandle.WaitOne(500) }
      if ($entry.Async.IsCompleted) { try { [void]$entry.Shell.EndInvoke($entry.Async) } catch { } }
      else { try { $entry.Shell.Stop() } catch { } }
    } catch { }
    try { $entry.Shell.Dispose() } catch { }
    try { if ($entry.Async.IsCompleted) { $entry.Runspace.Close() }; $entry.Runspace.Dispose() } catch { }
  }
}

function Start-LogPumps {
  param([System.Diagnostics.Process]$Proc)
  Stop-LogPumps
  foreach ($reader in @($Proc.StandardOutput, $Proc.StandardError)) {
    try {
      $pumpRunspace = [runspacefactory]::CreateRunspace()
      $pumpRunspace.Open()
      $pumpShell = [powershell]::Create()
      $pumpShell.Runspace = $pumpRunspace
      [void]$pumpShell.AddScript({
        param($pipeReader, $lineQueue)
        try {
          while ($null -ne ($text = $pipeReader.ReadLine())) { $lineQueue.Enqueue($text) }
        } catch { }
      }).AddArgument($reader).AddArgument($script:St.LogQueue)
      $async = $pumpShell.BeginInvoke()
      $script:St.Pumps += @{ Shell = $pumpShell; Runspace = $pumpRunspace; Async = $async }
    } catch {
      Write-TrayLog ('启动日志泵失败：' + $_.Exception.Message)
    }
  }
}

# ── 进程与健康探测 ──────────────────────────────────────────
function Invoke-QuietProcess {
  param([string]$FilePath, [string]$Arguments = '', [int]$TimeoutMs = 10000)
  $child = $null
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.Arguments = $Arguments
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $child = [System.Diagnostics.Process]::Start($psi)
    $outTask = $child.StandardOutput.ReadToEndAsync()
    $errTask = $child.StandardError.ReadToEndAsync()
    if (-not $child.WaitForExit($TimeoutMs)) {
      try { $child.Kill() } catch { }
      try { [void]$child.WaitForExit(2000) } catch { }
    }
    $output = ''
    try { $output = $outTask.Result } catch { }
    try { [void]$errTask.Wait(1000) } catch { }
    return ($output -split "`r?`n")
  } catch {
    return @()
  } finally {
    if ($child -ne $null) { try { $child.Dispose() } catch { } }
  }
}

function Resolve-NodeExe {
  if ($NodeExe -ne '' -and [System.IO.File]::Exists($NodeExe)) { return $NodeExe }
  if ($script:St.NodeExeCache -ne '' -and [System.IO.File]::Exists($script:St.NodeExeCache)) { return $script:St.NodeExeCache }
  $candidates = @()
  if ($env:CBG_NODE_EXE) { $candidates += $env:CBG_NODE_EXE }
  $candidates += $DefaultNodePath
  foreach ($candidate in $candidates) {
    if ($candidate -and [System.IO.File]::Exists($candidate)) {
      $script:St.NodeExeCache = $candidate
      return $candidate
    }
  }
  $command = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($null -ne $command -and $command.Source) {
    $script:St.NodeExeCache = $command.Source
    return $command.Source
  }
  return ''
}

function Test-PortListening {
  $client = $null
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $async = $client.BeginConnect($ProbeHost, $Port, $null, $null)
    if (-not $async.AsyncWaitHandle.WaitOne($PortProbeTimeoutMs)) { return $false }
    $client.EndConnect($async)
    return $true
  } catch {
    return $false
  } finally {
    if ($client -ne $null) { try { $client.Close() } catch { } }
  }
}

function Test-Health {
  $url = 'http://{0}:{1}/health' -f $ProbeHost, $Port
  $request = $null
  $response = $null
  $reader = $null
  try {
    $request = [System.Net.HttpWebRequest]::Create($url)
    $request.Method = 'GET'
    $request.Timeout = $HealthTimeoutMs
    $request.ReadWriteTimeout = $HealthTimeoutMs
    $request.Proxy = New-Object System.Net.WebProxy
    $request.KeepAlive = $false
    $response = $request.GetResponse()
    if ([int]$response.StatusCode -ne 200) { return $null }
    $stream = $response.GetResponseStream()
    if ($stream -eq $null) { return $null }
    $reader = New-Object System.IO.StreamReader -ArgumentList $stream, ([System.Text.Encoding]::UTF8)
    $body = $reader.ReadToEnd()
    if ([string]::IsNullOrWhiteSpace($body)) { return $null }
    return ($body | ConvertFrom-Json)
  } catch {
    return $null
  } finally {
    if ($reader -ne $null) { try { $reader.Close() } catch { } }
    if ($response -ne $null) { try { $response.Close() } catch { } }
    if ($request -ne $null) { try { $request.Abort() } catch { } }
  }
}

function Get-PortOwnerPid {
  try {
    $connections = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop
    foreach ($connection in @($connections)) {
      if ($connection.OwningProcess -gt 0) { return [int]$connection.OwningProcess }
    }
  } catch { }
  try {
    $lines = Invoke-QuietProcess -FilePath 'netstat.exe' -Arguments '-ano -p tcp'
    $pattern = ':' + $Port + '\s+\S+\s+LISTENING\s+(\d+)\s*$'
    foreach ($line in @($lines)) {
      if ([string]$line -match $pattern) { return [int]$Matches[1] }
    }
  } catch { }
  return 0
}

function Set-NextRestart {
  param([int]$DelaySeconds = 0)
  $script:St.NeedRestart = $true
  $script:St.NextRestartAt = (Get-Date).AddSeconds($DelaySeconds)
}

# ── 网关子进程生命周期 ──────────────────────────────────────
function Stop-GatewayProcess {
  param([System.Diagnostics.Process]$Proc, [string]$Reason = '停止')
  if ($null -eq $Proc) { return }
  $exited = $true
  try { $exited = $Proc.HasExited } catch { $exited = $true }
  if (-not $exited) {
    Write-TrayLog ('停止网关进程 PID=' + $Proc.Id + '（原因：' + $Reason + '）')
    # Windows 没有 POSIX 信号：先不带 /F 试一次温和结束（对无窗口 node 通常无效），
    # 再强制结束整个进程树。SQLite 的 WAL 在下次打开时会自动恢复。
    [void](Invoke-QuietProcess -FilePath 'taskkill.exe' -Arguments ('/PID ' + $Proc.Id + ' /T'))
    $finished = $false
    try { $finished = $Proc.WaitForExit(800) } catch { $finished = $true }
    if (-not $finished) {
      [void](Invoke-QuietProcess -FilePath 'taskkill.exe' -Arguments ('/PID ' + $Proc.Id + ' /T /F'))
      try { $finished = $Proc.WaitForExit(5000) } catch { $finished = $true }
    }
    if (-not $finished) {
      try { $Proc.Kill() } catch { }
      try { [void]$Proc.WaitForExit(3000) } catch { }
    }
  }
  Stop-LogPumps
  Drain-LogQueue
  Close-LogWriter
  try { $Proc.Dispose() } catch { }
}

function Start-Gateway {
  if ($script:St.Stopping) { return $false }
  if ($script:St.Proc -ne $null) {
    $alive = $false
    try { $alive = -not $script:St.Proc.HasExited } catch { $alive = $false }
    if ($alive) { return $false }
  }
  if (Test-PortListening) {
    Write-TrayLog ('端口 ' + $Port + ' 已有服务在监听，跳过拉起')
    $script:St.NeedRestart = $false
    $script:St.NextRestartAt = $null
    return $false
  }
  if (-not [System.IO.File]::Exists($GatewayEntry)) {
    Write-TrayLog ('找不到网关入口：' + $GatewayEntry)
    $script:St.Crashes = $script:St.Crashes + 1
    Set-NextRestart -DelaySeconds $CrashBackoffSeconds
    return $false
  }
  $node = Resolve-NodeExe
  if ($node -eq '' -or -not [System.IO.File]::Exists($node)) {
    Write-TrayLog '找不到 node.exe（可设置环境变量 CBG_NODE_EXE 或参数 -NodeExe）'
    $script:St.Crashes = $script:St.Crashes + 1
    Set-NextRestart -DelaySeconds $CrashBackoffSeconds
    return $false
  }
  try {
    Open-LogWriter
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $node
    $info.Arguments = '"' + $GatewayEntry + '"'
    $info.WorkingDirectory = $RepoRoot
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.RedirectStandardInput = $false
    $info.StandardOutputEncoding = $Utf8NoBom
    $info.StandardErrorEncoding = $Utf8NoBom
    $info.EnvironmentVariables['CBG_DATA_DIR'] = $DataDir
    $info.EnvironmentVariables['CBG_PORT'] = [string]$Port
    $info.EnvironmentVariables['CBG_HOST'] = $HostAddr
    $proc = [System.Diagnostics.Process]::Start($info)
    $script:St.Proc = $proc
    $script:St.LastStart = Get-Date
    $script:St.NeedRestart = $false
    $script:St.NextRestartAt = $null
    $script:St.HealthOk = $false
    Start-LogPumps -Proc $proc
    Write-TrayLog ('已拉起网关 PID=' + $proc.Id + '，node=' + $node + '，入口=' + $GatewayEntry + '，数据目录=' + $DataDir)
    return $true
  } catch {
    Write-TrayLog ('拉起网关失败：' + $_.Exception.Message)
    $script:St.Proc = $null
    $script:St.Crashes = $script:St.Crashes + 1
    $delay = $HealthIntervalSeconds
    if ($script:St.Crashes -gt $CrashFastRestarts) { $delay = $CrashBackoffSeconds }
    Set-NextRestart -DelaySeconds $delay
    return $false
  }
}

function Restart-Gateway {
  if ($script:St.Stopping) { return }
  Write-TrayLog '收到重启请求'
  $script:St.Stopping = $true
  try {
    if ($script:St.Proc -ne $null) { Stop-GatewayProcess -Proc $script:St.Proc -Reason '重启' }
    $script:St.Proc = $null
    # 若是外部（非本托盘拉起的）旧 node 占着端口，一并结束，保证新进程能绑定
    if (Test-PortListening) {
      $ownerPid = Get-PortOwnerPid
      if ($ownerPid -gt 0 -and $ownerPid -ne $PID) {
        $owner = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
        if ($null -ne $owner -and $owner.ProcessName -ieq 'node') {
          Write-TrayLog ('结束占用端口 ' + $Port + ' 的旧 node 进程 PID=' + $ownerPid)
          [void](Invoke-QuietProcess -FilePath 'taskkill.exe' -Arguments ('/PID ' + $ownerPid + ' /T /F'))
          Start-Sleep -Milliseconds 500
        } else {
          Write-TrayLog ('端口 ' + $Port + ' 被非 node 进程占用（PID=' + $ownerPid + '），不处理')
        }
      }
    }
  } catch {
    Write-TrayLog ('重启前停止旧进程异常：' + $_.Exception.Message)
  } finally {
    $script:St.Stopping = $false
  }
  $script:St.Crashes = 0
  $script:St.NeedRestart = $false
  $script:St.NextRestartAt = $null
  [void](Start-Gateway)
  Invoke-Tick
}

# ── 托盘图标（内置绘制，不依赖外部 .ico）─────────────────────
function Get-StateIcon {
  param([string]$State)
  if ($script:St.IconCache.ContainsKey($State)) { return $script:St.IconCache[$State] }
  $color = [System.Drawing.Color]::FromArgb(215, 58, 73)   # 离线 / 异常：红
  if ($State -eq 'online') { $color = [System.Drawing.Color]::FromArgb(46, 160, 67) }       # 在线：绿
  if ($State -eq 'starting') { $color = [System.Drawing.Color]::FromArgb(210, 153, 34) }    # 启动中：黄

  $bitmap = New-Object System.Drawing.Bitmap -ArgumentList 32, 32
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  try {
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.Clear([System.Drawing.Color]::Transparent)
    $fill = New-Object System.Drawing.SolidBrush -ArgumentList $color
    try { $graphics.FillEllipse($fill, 2, 2, 28, 28) } finally { $fill.Dispose() }
    $edge = New-Object System.Drawing.Pen -ArgumentList ([System.Drawing.Color]::FromArgb(120, 0, 0, 0)), ([single]1.5)
    try { $graphics.DrawEllipse($edge, 2, 2, 28, 28) } finally { $edge.Dispose() }
    $core = New-Object System.Drawing.SolidBrush -ArgumentList ([System.Drawing.Color]::FromArgb(235, 255, 255, 255))
    try { $graphics.FillEllipse($core, 11, 11, 10, 10) } finally { $core.Dispose() }
  } finally {
    $graphics.Dispose()
  }
  $handle = [IntPtr]::Zero
  $icon = $null
  try {
    $handle = $bitmap.GetHicon()
    $icon = [System.Drawing.Icon]::FromHandle($handle)
  } finally {
    $bitmap.Dispose()
  }
  $entry = @{ Icon = $icon; Handle = $handle }
  $script:St.IconCache[$State] = $entry
  return $entry
}

function Release-StateIcons {
  foreach ($key in @($script:St.IconCache.Keys)) {
    $entry = $script:St.IconCache[$key]
    if ($null -eq $entry) { continue }
    try { $entry.Icon.Dispose() } catch { }
    if ($script:St.HasDestroyIcon -and $entry.Handle -ne [IntPtr]::Zero) {
      try { [void][TokengatewayTray.NativeMethods]::DestroyIcon($entry.Handle) } catch { }
    }
  }
  $script:St.IconCache.Clear()
}

# ── 托盘界面刷新 ────────────────────────────────────────────
function Update-TrayUi {
  param(
    [bool]$Online,
    $Health = $null
  )
  if ($script:St.NotifyIcon -eq $null) { return }
  $procAlive = $false
  if ($script:St.Proc -ne $null) {
    try { $procAlive = -not $script:St.Proc.HasExited } catch { $procAlive = $false }
  }
  $state = 'offline'
  if ($Online) { $state = 'online' }
  elseif ($procAlive -and -not $script:St.Stopping) { $state = 'starting' }

  if ($script:St.LastUiState -ne $state) {
    try { $script:St.NotifyIcon.Icon = (Get-StateIcon -State $state).Icon } catch { }
    if ($script:St.LastUiState -ne '') { Write-TrayLog ('状态切换：' + $script:St.LastUiState + ' -> ' + $state) }
    $script:St.LastUiState = $state
  }

  $enabledCount = $null
  $totalCount = $null
  $activeSessions = $null
  if ($Online -and $Health -ne $null) {
    try {
      if ($Health.accounts -ne $null -and $Health.accounts.total -ne $null) {
        $enabledCount = $Health.accounts.enabled
        $totalCount = $Health.accounts.total
      }
    } catch { }
    try {
      if ($Health.sessions -ne $null -and $Health.sessions.activeSessions -ne $null) {
        $activeSessions = $Health.sessions.activeSessions
      }
    } catch { }
  }

  $tooltip = 'Token Gateway (' + $Port + ') - 未就绪'
  if ($Online) {
    $tooltip = 'Token Gateway (' + $Port + ') - 运行中'
    if ($totalCount -ne $null) {
      $tooltip = 'Token Gateway :' + $Port + ' | ' + $enabledCount + '/' + $totalCount + ' 在线'
      if ($activeSessions -ne $null) { $tooltip = $tooltip + ' · ' + $activeSessions + ' 活跃' }
    }
  }
  if ($tooltip.Length -gt 63) { $tooltip = $tooltip.Substring(0, 63) }
  if ($script:St.LastTooltip -ne $tooltip) {
    try { $script:St.NotifyIcon.Text = $tooltip } catch { }
    $script:St.LastTooltip = $tooltip
  }

  $endpoint = '{0}:{1}' -f $ProbeHost, $Port
  $statusText = '状态：离线'
  if ($state -eq 'online') {
    $statusText = '状态：运行中 (' + $endpoint + ')'
    if ($totalCount -ne $null) {
      $statusText = $statusText + ' · ' + $enabledCount + '/' + $totalCount + ' 账号'
      if ($activeSessions -ne $null) { $statusText = $statusText + ' · ' + $activeSessions + ' 活跃' }
    } elseif ($activeSessions -ne $null) {
      $statusText = $statusText + ' · ' + $activeSessions + ' 活跃'
    }
  } elseif ($state -eq 'starting') {
    $statusText = '状态：启动中 (' + $endpoint + ')'
  }
  if ($script:St.StatusItem -ne $null -and $script:St.StatusItem.Text -ne $statusText) {
    $script:St.StatusItem.Text = $statusText
  }
}

function Show-TrayBalloon {
  param([string]$Text, [string]$Title = 'Token Gateway')
  try {
    if ($script:St.NotifyIcon -ne $null) {
      $script:St.NotifyIcon.ShowBalloonTip(2500, $Title, $Text, [System.Windows.Forms.ToolTipIcon]::Info)
    }
  } catch { }
}

# ── 菜单动作 ────────────────────────────────────────────────
function Open-AdminPage {
  try {
    $url = 'http://{0}:{1}/admin' -f $ProbeHost, $Port
    Start-Process -FilePath $url
  } catch {
    Write-TrayLog ('打开管理台失败：' + $_.Exception.Message)
  }
}

function Open-DataFolder {
  try {
    Ensure-Dir -Path $DataDir
    Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + $DataDir + '"')
  } catch {
    Write-TrayLog ('打开数据目录失败：' + $_.Exception.Message)
  }
}

function Open-GatewayLog {
  try {
    Ensure-Dir -Path $LogDir
    if (-not [System.IO.File]::Exists($LogFile)) { [System.IO.File]::WriteAllText($LogFile, '', $Utf8NoBom) }
    Start-Process -FilePath 'notepad.exe' -ArgumentList ('"' + $LogFile + '"')
  } catch {
    Write-TrayLog ('打开日志失败：' + $_.Exception.Message)
  }
}

# ── 开机自启（当前用户登录计划任务，无需管理员）──────────────
function Get-AutostartTask {
  try { return Get-ScheduledTask -TaskName $TrayTaskName -ErrorAction SilentlyContinue } catch { return $null }
}

function Test-Autostart {
  return ($null -ne (Get-AutostartTask))
}

function Enable-Autostart {
  if (-not [System.IO.File]::Exists($TrayLauncher)) { throw ('找不到托盘启动脚本：' + $TrayLauncher) }
  $userId = $env:USERNAME
  if ($env:USERDOMAIN) { $userId = $env:USERDOMAIN + '\' + $env:USERNAME }
  $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('//nologo "{0}"' -f $TrayLauncher)
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
  try { $trigger.Delay = 'PT10S' } catch { }
  $principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  $description = 'Token Gateway 本机托盘（登录后自动启动；当前用户，无需管理员）'
  [void](Register-ScheduledTask -TaskName $TrayTaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description $description -Force)
}

function Disable-Autostart {
  $task = Get-AutostartTask
  if ($null -ne $task) { Unregister-ScheduledTask -TaskName $TrayTaskName -Confirm:$false }
}

# ── 周期检查（每 HealthIntervalSeconds 秒一次）────────────────
function Invoke-Tick {
  try {
    Drain-LogQueue

    # 运行期日志超限：截断保留末尾 2000 行后重开写入流
    if ($script:St.LogStream -ne $null) {
      $overflow = $false
      try { $overflow = ($script:St.LogStream.Length -gt $LogMaxBytes) } catch { $overflow = $false }
      if ($overflow) {
        Write-TrayLog ('gateway.log 超过 2MB，截断保留末尾 ' + $LogKeepLines + ' 行')
        Open-LogWriter
      }
    }

    # 子进程存活检查
    $proc = $script:St.Proc
    if ($null -ne $proc) {
      $exited = $false
      try { $exited = $proc.HasExited } catch { $exited = $true }
      if ($exited) {
        $code = $null
        try { $code = $proc.ExitCode } catch { }
        Stop-LogPumps
        Drain-LogQueue
        try { Limit-LogFile -Path $LogFile -MaxBytes $LogMaxBytes -KeepLines $LogKeepLines } catch { }
        $ran = ((Get-Date) - $script:St.LastStart).TotalSeconds
        $script:St.Proc = $null
        try { $proc.Dispose() } catch { }
        if (-not $script:St.Stopping) {
          if ($ran -ge $HealthyResetSeconds) { $script:St.Crashes = 1 } else { $script:St.Crashes = $script:St.Crashes + 1 }
          if ($script:St.Crashes -gt $CrashFastRestarts) {
            Set-NextRestart -DelaySeconds $CrashBackoffSeconds
            Write-TrayLog ('网关进程异常退出（退出码 ' + $code + '，运行 ' + [int]$ran + ' 秒）；已连续崩溃 ' + $script:St.Crashes + ' 次，' + $CrashBackoffSeconds + ' 秒后重试')
          } else {
            Set-NextRestart -DelaySeconds 0
            Write-TrayLog ('网关进程异常退出（退出码 ' + $code + '，运行 ' + [int]$ran + ' 秒），立即自动拉起（连续第 ' + $script:St.Crashes + ' 次）')
          }
        } else {
          Write-TrayLog ('网关进程已停止（退出码 ' + $code + '）')
        }
      }
    }

    # 异常退出后自动拉起（端口上已有别的服务时不抢）
    if ($script:St.NeedRestart -and -not $script:St.Stopping) {
      $due = $true
      if ($script:St.NextRestartAt -ne $null -and (Get-Date) -lt $script:St.NextRestartAt) { $due = $false }
      if ($due) { [void](Start-Gateway) }
    }

    # 健康检查 + 刷新托盘状态
    $health = Test-Health
    $online = ($health -ne $null)
    $script:St.HealthOk = $online
    Update-TrayUi -Online $online -Health $health
  } catch {
    Write-TrayLog ('定时检查异常：' + $_.Exception.Message)
  }
}

function Invoke-Shutdown {
  $script:St.Stopping = $true
  try { if ($script:St.Timer -ne $null) { $script:St.Timer.Stop(); $script:St.Timer.Dispose() } } catch { }
  try { Stop-GatewayProcess -Proc $script:St.Proc -Reason '托盘退出' } catch { }
  $script:St.Proc = $null
  try { if ($script:St.NotifyIcon -ne $null) { $script:St.NotifyIcon.Visible = $false; $script:St.NotifyIcon.Dispose() } } catch { }
  try { if ($script:St.Menu -ne $null) { $script:St.Menu.Dispose() } } catch { }
  try { if ($script:St.BoldFont -ne $null) { $script:St.BoldFont.Dispose() } } catch { }
  Release-StateIcons
  Close-LogWriter
  Stop-LogPumps
  try { if ($script:St.Mutex -ne $null) { $script:St.Mutex.Dispose() } } catch { }
}

# ══════════════════════════════════════════════════════════════
# 主流程
# ══════════════════════════════════════════════════════════════

# 命令行开关：只注册/注销开机自启，不进托盘消息循环
if ($RegisterAutostart -or $UnregisterAutostart) {
  $code = 0
  try {
    if ($RegisterAutostart) {
      Enable-Autostart
      Write-Output ('已注册开机自启计划任务：' + $TrayTaskName + '（用户 ' + $env:USERNAME + '，登录时执行 ' + $TrayLauncher + '）')
    }
    if ($UnregisterAutostart) {
      Disable-Autostart
      Write-Output ('已注销开机自启计划任务：' + $TrayTaskName)
    }
  } catch {
    $code = 1
    Write-Output ('操作失败：' + $_.Exception.Message)
  }
  exit $code
}

# 单实例互斥：重复启动静默退出，避免出现双托盘
$createdNew = $false
try {
  $script:St.Mutex = [System.Threading.Mutex]::new($false, $MutexName, [ref]$createdNew)
} catch {
  try {
    $script:St.Mutex = [System.Threading.Mutex]::new($false, $FallbackMutexName, [ref]$createdNew)
  } catch {
    $createdNew = $true
  }
}
if (-not $createdNew) {
  Write-TrayLog '已有托盘实例在运行，本次启动静默退出'
  try { if ($script:St.Mutex -ne $null) { $script:St.Mutex.Dispose() } } catch { }
  exit 0
}
$script:St.MutexCreated = $true

Ensure-Dir -Path $DataDir
Ensure-Dir -Path $LogDir
try { Limit-LogFile -Path $TrayLogFile -MaxBytes $TrayLogMaxBytes -KeepLines $TrayLogKeepLines } catch { }
Write-TrayLog ('托盘启动：端口=' + $Port + ' 地址=' + $HostAddr + ' 数据目录=' + $DataDir)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

# DestroyIcon 用来释放 GetHicon 拿到的原生图标句柄，避免 GDI 句柄泄漏
try {
  if (-not ('TokengatewayTray.NativeMethods' -as [type])) {
    Add-Type -Namespace TokengatewayTray -Name NativeMethods -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool DestroyIcon(System.IntPtr hIcon);'
  }
  $script:St.HasDestroyIcon = $true
} catch {
  Write-TrayLog ('DestroyIcon 绑定失败（忽略，图标句柄最多 3 个）：' + $_.Exception.Message)
}

$exitCode = 0
try {
  # ── 右键菜单 ──────────────────────────────────────────────
  $menu = New-Object System.Windows.Forms.ContextMenuStrip

  $statusItem = New-Object System.Windows.Forms.ToolStripMenuItem -ArgumentList '状态：离线'
  $statusItem.Enabled = $false

  $adminItem = New-Object System.Windows.Forms.ToolStripMenuItem -ArgumentList '打开管理台'
  $script:St.BoldFont = New-Object System.Drawing.Font -ArgumentList $adminItem.Font, ([System.Drawing.FontStyle]::Bold)
  $adminItem.Font = $script:St.BoldFont
  $adminItem.add_Click({ Open-AdminPage })

  $dataDirItem = New-Object System.Windows.Forms.ToolStripMenuItem -ArgumentList '打开数据目录'
  $dataDirItem.add_Click({ Open-DataFolder })

  $logItem = New-Object System.Windows.Forms.ToolStripMenuItem -ArgumentList '查看日志'
  $logItem.add_Click({ Open-GatewayLog })

  $restartItem = New-Object System.Windows.Forms.ToolStripMenuItem -ArgumentList '重启服务'
  $restartItem.add_Click({ Restart-Gateway })

  $autoItem = New-Object System.Windows.Forms.ToolStripMenuItem -ArgumentList '开机自启'
  $autoItem.CheckOnClick = $true
  $autoItem.Checked = (Test-Autostart)
  $autoItem.add_Click({
    if ($script:St.AutoBusy) { return }
    $script:St.AutoBusy = $true
    try {
      if ($script:St.AutoItem.Checked) {
        Enable-Autostart
        Write-TrayLog ('已注册开机自启计划任务 ' + $TrayTaskName)
        Show-TrayBalloon -Text '已开启开机自启（当前用户登录计划任务）'
      } else {
        Disable-Autostart
        Write-TrayLog ('已注销开机自启计划任务 ' + $TrayTaskName)
        Show-TrayBalloon -Text '已关闭开机自启'
      }
    } catch {
      $script:St.AutoItem.Checked = -not $script:St.AutoItem.Checked
      Write-TrayLog ('切换开机自启失败：' + $_.Exception.Message)
      [void][System.Windows.Forms.MessageBox]::Show(("切换开机自启失败：`r`n" + $_.Exception.Message), 'Token Gateway', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning)
    } finally {
      $script:St.AutoBusy = $false
    }
  })

  $exitItem = New-Object System.Windows.Forms.ToolStripMenuItem -ArgumentList '退出'
  $exitItem.add_Click({
    $script:St.Stopping = $true
    Write-TrayLog '用户点击退出，停止网关子进程后退出托盘'
    [System.Windows.Forms.Application]::Exit()
  })

  [void]$menu.Items.Add($statusItem)
  [void]$menu.Items.Add($adminItem)
  [void]$menu.Items.Add($dataDirItem)
  [void]$menu.Items.Add($logItem)
  [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
  [void]$menu.Items.Add($restartItem)
  [void]$menu.Items.Add($autoItem)
  [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
  [void]$menu.Items.Add($exitItem)

  $script:St.Menu = $menu
  $script:St.StatusItem = $statusItem
  $script:St.AutoItem = $autoItem

  # ── 托盘图标 ──────────────────────────────────────────────
  $notifyIcon = New-Object System.Windows.Forms.NotifyIcon
  $notifyIcon.Icon = (Get-StateIcon -State 'starting').Icon
  $notifyIcon.Text = 'Token Gateway (' + $Port + ') - 未就绪'
  $notifyIcon.ContextMenuStrip = $menu
  $notifyIcon.add_DoubleClick({ Open-AdminPage })
  $notifyIcon.Visible = $true
  $script:St.NotifyIcon = $notifyIcon

  # ── 定时健康检查 ──────────────────────────────────────────
  $timer = New-Object System.Windows.Forms.Timer
  $timer.Interval = $HealthIntervalSeconds * 1000
  $timer.add_Tick({ Invoke-Tick })
  $script:St.Timer = $timer

  if (-not $NoStart) { [void](Start-Gateway) }
  Update-TrayUi -Online $false
  $timer.Start()
  Invoke-Tick
  [System.Windows.Forms.Application]::Run()
} catch {
  $exitCode = 1
  Write-TrayLog ('托盘异常退出：' + $_.Exception.Message)
} finally {
  try { Invoke-Shutdown } catch { }
  Write-TrayLog '托盘已退出'
}
exit $exitCode
