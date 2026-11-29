# BNL One-Line Installer for Windows + WSL2 (v23 beta)
# Usage (PowerShell):
#   $p = Join-Path $env:TEMP 'bnl-install.ps1'
#   Invoke-WebRequest 'https://raw.githubusercontent.com/bootarou/blockchain-network-launcher/main/install.ps1' -OutFile $p
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File $p

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$InstallerUrl       = 'https://raw.githubusercontent.com/bootarou/blockchain-network-launcher/main/install.ps1'
$LinuxInstallerUrl  = 'https://raw.githubusercontent.com/bootarou/blockchain-network-launcher/main/install-wsl.sh'
$DistroName         = 'Ubuntu'
$BnlWebUrl          = 'http://127.0.0.1:5173'
$BnlProbeUrl        = 'http://127.0.0.1:5173'
$StateDir            = Join-Path $env:LOCALAPPDATA 'BNL'
$LocalInstallerPath = Join-Path $StateDir 'install.ps1'
$LinuxInstallerPath = Join-Path $StateDir 'install-wsl.sh'
$RunOnceName         = 'BNLInstallerResume'
$LogPath             = Join-Path $StateDir 'install.log'
$TranscriptStarted   = $false
$ServicingWaitSeconds       = 60
$ServicingWaitReportSeconds = 30

function Write-Step([string]$Message) {
    Write-Host "`n============================================================" -ForegroundColor DarkCyan
    Write-Host " BNL | $Message" -ForegroundColor Cyan
    Write-Host "============================================================" -ForegroundColor DarkCyan
}

function Write-Ok([string]$Message) {
    Write-Host "[OK] $Message" -ForegroundColor Green
}

function Write-Warn([string]$Message) {
    Write-Host "[WARN] $Message" -ForegroundColor Yellow
}

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function ConvertFrom-SecureStringPlain {
    param([Parameter(Mandatory=$true)][Security.SecureString]$SecureString)

    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureString)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
    }
}


function Read-BnlBranch {
    param([string]$DefaultBranch = 'feat-empty-block-policy-cf')

    $allowedBranches = @(
        'main',
        'feat-custom-catapult',
        'feat-empty-block-policy-cf',
        'feat-PQC-custom-catapult',
        'feat-empty-block-policy'
    )

    if ($allowedBranches -notcontains $DefaultBranch) {
        $DefaultBranch = 'feat-empty-block-policy-cf'
    }

    # feat-PQC-custom-catapult is not listed in the menu, but stays accepted
    # (typed by name, or as the default when already installed) so a rerun on
    # such an install never switches it to another branch on Enter.
    $editionNames = @{
        'feat-empty-block-policy-cf' = 'BNL client'
        'main'                       = 'Symbol official client'
        'feat-custom-catapult'       = 'BNL Custom (developer)'
        'feat-empty-block-policy'    = 'BNL PQC (test)'
        'feat-PQC-custom-catapult'   = 'BNL PQC base (not listed)'
    }

    Write-Step 'BNL edition selection'
    Write-Host 'インストール / 更新する BNL の種類を選んでください。' -ForegroundColor White
    Write-Host 'Choose the BNL edition to install or update.' -ForegroundColor White
    Write-Host ''
    Write-Host '  1) BNL client                                  [branch: feat-empty-block-policy-cf]' -ForegroundColor Cyan
    Write-Host '     BNL 独自機能を追加した Catapult で動かす版です。' -ForegroundColor White
    Write-Host '     - Catapult : nftdrive/bnl-catapult-server:1.0.3.11-cf1-ebp (BNL 版 1.0.3.11)' -ForegroundColor DarkGray
    Write-Host '                  公式 Catapult 1.0.3.11 / 1.0.3.9 / 1.0.3.7 / 1.0.3.6 も選べます' -ForegroundColor DarkGray
    Write-Host '     - 追加機能 : chainFinalizationHeight (ブロック生成を停止するチェーンの高さ)' -ForegroundColor DarkGray
    Write-Host '                  emptyBlockPolicy (空ブロック抑制: トランザクションが無い間のブロック生成を抑える)' -ForegroundColor DarkGray
    Write-Host '                  公式 1.0.3.11 の VRF 修正と finalization 同期の修正' -ForegroundColor DarkGray
    Write-Host '     - 用途     : 独自ネットワーク (プライベート / データチェーン) の作成・参加、' -ForegroundColor DarkGray
    Write-Host '                  Symbol mainnet / testnet への参加' -ForegroundColor DarkGray
    Write-Host '     - BNL 独自の設定は自動で入ります。mainnet / testnet では公式と同じ動作になる値に固定されます。' -ForegroundColor DarkGray
    Write-Host ''
    Write-Host '  2) Symbol official client                      [branch: main]' -ForegroundColor Cyan
    Write-Host '     Symbol 公式の Catapult をそのまま使う標準版です。' -ForegroundColor White
    Write-Host '     - Catapult : symbolplatform/symbol-server 1.0.3.11 / 1.0.3.9 / 1.0.3.7 / 1.0.3.6 (公式)' -ForegroundColor DarkGray
    Write-Host '     - 追加機能 : なし (BNL 独自の機能は含みません)' -ForegroundColor DarkGray
    Write-Host '     - 用途     : 公式ノードと同じ構成で、Symbol mainnet / testnet や独自ネットワークを動かす' -ForegroundColor DarkGray
    Write-Host ''
    Write-Host '  3) BNL Custom (開発者向け / for developers)     [branch: feat-custom-catapult]' -ForegroundColor Cyan
    Write-Host '     自分でビルドした Catapult イメージを試すための版です。通常は選ばないでください。' -ForegroundColor White
    Write-Host '     - Catapult : 既定は公式 1.0.3.11。.env の CUSTOM_SERVER_IMAGE で任意のイメージを追加' -ForegroundColor DarkGray
    Write-Host '     - 追加設定 : .env の CUSTOM_CONFIG_PATCHES で任意の config プロパティを追加' -ForegroundColor DarkGray
    Write-Host ''
    Write-Host '  4) BNL PQC (試験用 / for testing)               [branch: feat-empty-block-policy]' -ForegroundColor Cyan
    Write-Host '     耐量子計算機暗号 (PQC) に対応した Catapult で動かす試験用の版です。' -ForegroundColor White
    Write-Host '     - Catapult : nftdrive/bnl-catapult-server-pqc:1.0.3.9-bnl-ebp (BNL PQC 版 1.0.3.9)' -ForegroundColor DarkGray
    Write-Host '     - 暗号     : ML-DSA-44 (署名) / ML-KEM-768 (鍵交換・TLS) / iVRF (ブロック抽選)' -ForegroundColor DarkGray
    Write-Host '     - 追加機能 : emptyBlockPolicy (空ブロック抑制。プライベート / データチェーンの既定は heartbeat、86400 秒間隔)' -ForegroundColor DarkGray
    Write-Host '     - 用途     : PQC 独自ネットワークの作成・参加 (試験・検証用)' -ForegroundColor DarkGray
    Write-Host '     - 非公式・実験的な版です。Symbol mainnet / testnet には参加できません。' -ForegroundColor Yellow
    Write-Host ''
    Write-Host "Current/default: $($editionNames[$DefaultBranch]) [branch: $DefaultBranch]" -ForegroundColor Green

    while ($true) {
        $value = Read-Host 'Select [1-4, Enter = current/default]'
        if ([string]::IsNullOrWhiteSpace($value)) {
            return $DefaultBranch
        }

        $value = $value.Trim()
        switch ($value) {
            '1' { return 'feat-empty-block-policy-cf' }
            '2' { return 'main' }
            '3' { return 'feat-custom-catapult' }
            '4' { return 'feat-empty-block-policy' }
            default {
                if ($allowedBranches -contains $value) {
                    return $value
                }
                Write-Warn 'Select 1-4.'
            }
        }
    }
}

function Read-BnlBindAddress {
    param([string]$DefaultAddress = '127.0.0.1')

    Write-Step 'BNL bind address'
    Write-Host 'Choose the Windows/WSL host address used to publish the BNL Web UI and API.' -ForegroundColor White
    Write-Host 'Recommended: 127.0.0.1 (local PC only)' -ForegroundColor Green
    Write-Host 'Example: 0.0.0.0 exposes BNL on all host interfaces; use only when intentionally allowing network access.' -ForegroundColor Yellow
    Write-Host ''

    while ($true) {
        $value = Read-Host "BIND_ADDRESS [$DefaultAddress]"
        if ([string]::IsNullOrWhiteSpace($value)) {
            $value = $DefaultAddress
        }
        $value = $value.Trim()

        $parsed = $null
        if ([System.Net.IPAddress]::TryParse($value, [ref]$parsed) -and
            $parsed.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
            if ($value -ne '127.0.0.1') {
                Write-Warn "BIND_ADDRESS=$value may make BNL reachable beyond this PC depending on routing/firewall settings."
            }
            return $value
        }

        Write-Warn 'Enter a valid IPv4 address, for example 127.0.0.1 or 0.0.0.0.'
    }
}

function Read-BnlAdminPassword {
    Write-Step 'BNL administrator password'
    Write-Host 'Create the password used to access the BNL administration UI.' -ForegroundColor White
    Write-Host 'Allowed: A-Z a-z 0-9 ! @ # % _ . -   Length: 8-64 characters' -ForegroundColor DarkGray
    Write-Host 'The password will not be displayed or written to the Windows install log.' -ForegroundColor DarkGray
    Write-Host ''

    while ($true) {
        $secure1 = Read-Host 'Admin password' -AsSecureString
        $secure2 = Read-Host 'Confirm password' -AsSecureString
        $plain1 = $null
        $plain2 = $null
        try {
            $plain1 = ConvertFrom-SecureStringPlain $secure1
            $plain2 = ConvertFrom-SecureStringPlain $secure2

            if ($plain1 -ne $plain2) {
                Write-Warn 'Passwords do not match. Please try again.'
                continue
            }
            if ($plain1 -notmatch '^[A-Za-z0-9!@#%_.-]{8,64}$') {
                Write-Warn 'Password must be 8-64 characters and use only: A-Z a-z 0-9 ! @ # % _ . -'
                continue
            }
            return $plain1
        }
        finally {
            $plain2 = $null
            $secure1 = $null
            $secure2 = $null
        }
    }
}

function Read-BnlAdminPasswordAction {
    Write-Step 'Existing BNL administrator password'
    Write-Host 'An ADMIN_PASSWORD is already configured.' -ForegroundColor White
    Write-Host 'The current password will never be displayed.' -ForegroundColor DarkGray
    Write-Host ''
    Write-Host '  1) Keep current password (default)' -ForegroundColor White
    Write-Host '  2) Change password' -ForegroundColor White
    Write-Host ''

    while ($true) {
        $value = Read-Host 'Select [1]'
        if ([string]::IsNullOrWhiteSpace($value) -or $value.Trim() -eq '1') {
            return 'keep'
        }
        if ($value.Trim() -eq '2') {
            return 'change'
        }
        Write-Warn 'Select 1 or 2.'
    }
}

function Invoke-Native {
    param(
        [Parameter(Mandatory=$true)][string]$FilePath,
        [Parameter(ValueFromRemainingArguments=$true)][string[]]$Arguments
    )
    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$FilePath exited with code $LASTEXITCODE"
    }
}


function Write-WslTextFile {
    param(
        [Parameter(Mandatory=$true)][string]$Text,
        [Parameter(Mandatory=$true)][string]$LinuxPath
    )

    # Only allow the installer-owned temporary paths used below.
    if ($LinuxPath -notmatch '^/tmp/bnl-[A-Za-z0-9._-]+$') {
        throw "Refusing unexpected WSL temporary path: $LinuxPath"
    }

    # Do not use a PowerShell pipeline to feed wsl.exe. Windows PowerShell 5.1
    # can alter native-process stdin / CRLF handling in ways that are fragile
    # across repeated WSL starts. Redirect stdin explicitly through .NET instead.
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'wsl.exe'
    $psi.Arguments = "-d $DistroName -u root -- bash -c `"umask 077; cat > '$LinuxPath'`""
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi

    try {
        if (-not $process.Start()) {
            throw "Could not start wsl.exe while writing $LinuxPath"
        }

        $process.StandardInput.Write($Text)
        $process.StandardInput.Close()

        $stdout = $process.StandardOutput.ReadToEnd()
        $stderr = $process.StandardError.ReadToEnd()
        $process.WaitForExit()

        if ($process.ExitCode -ne 0) {
            $detail = $stderr.Trim()
            if ($detail) {
                throw "Could not write $LinuxPath inside WSL (exit code $($process.ExitCode)): $detail"
            }
            throw "Could not write $LinuxPath inside WSL (exit code $($process.ExitCode))"
        }
    }
    finally {
        if ($process) {
            $process.Dispose()
        }
    }
}

function Stage-LocalInstaller {
    New-Item -Path $StateDir -ItemType Directory -Force | Out-Null

    # Keep a stable local copy for UAC elevation and post-reboot resume.
    # The installer is always executed with powershell.exe -File; downloaded
    # script text is never evaluated as an in-memory command string.
    if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {
        $sourcePath = [IO.Path]::GetFullPath($PSCommandPath)
        $targetPath = [IO.Path]::GetFullPath($LocalInstallerPath)

        if (-not [string]::Equals($sourcePath, $targetPath, [StringComparison]::OrdinalIgnoreCase)) {
            Copy-Item -LiteralPath $sourcePath -Destination $LocalInstallerPath -Force
        }
    }
    elseif (-not (Test-Path -LiteralPath $LocalInstallerPath)) {
        Invoke-WebRequest -UseBasicParsing -Uri ($InstallerUrl + '?cache=' + [guid]::NewGuid()) -OutFile $LocalInstallerPath
    }

    if (-not (Test-Path -LiteralPath $LocalInstallerPath)) {
        throw "Could not stage the local BNL installer at $LocalInstallerPath"
    }

    return $LocalInstallerPath
}

function Register-ResumeAfterReboot {
    New-Item -Path $StateDir -ItemType Directory -Force | Out-Null
    $resumeCommand = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$LocalInstallerPath`""
    $runOncePath = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
    New-ItemProperty -Path $runOncePath -Name $RunOnceName -Value $resumeCommand -PropertyType String -Force | Out-Null
}

function Remove-ResumeAfterReboot {
    $runOncePath = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
    Remove-ItemProperty -Path $runOncePath -Name $RunOnceName -ErrorAction SilentlyContinue
}

function Invoke-WslQuery {
    param([Parameter(Mandatory=$true)][string]$Arguments)

    # Query wsl.exe through the process API instead of the call operator, for two
    # reasons that both break machines where WSL is not installed yet:
    #
    #   1. Under $ErrorActionPreference = 'Stop', anything a native command writes
    #      to stderr becomes a terminating NativeCommandError in Windows
    #      PowerShell 5.1 - even with 2>$null, and before $LASTEXITCODE can be
    #      checked. wsl.exe reports "WSL is not installed" on stderr, so the
    #      installer aborted instead of going on to install WSL.
    #   2. wsl.exe writes UTF-16LE. Decoding it with the console code page turns
    #      the message into mojibake, which is what users saw in the error above.
    $result = [pscustomobject]@{ ExitCode = -1; Output = @(); Error = '' }

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'wsl.exe'
    $psi.Arguments = $Arguments
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::Unicode
    $psi.StandardErrorEncoding = [System.Text.Encoding]::Unicode

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi

    try {
        if (-not $process.Start()) { return $result }

        $stdout = $process.StandardOutput.ReadToEnd()
        $stderr = $process.StandardError.ReadToEnd()
        $process.WaitForExit()

        $result.ExitCode = $process.ExitCode
        $result.Output = @($stdout -split "`r?`n")
        $result.Error = $stderr.Trim()
        return $result
    }
    catch {
        # wsl.exe missing entirely (no WSL optional feature) lands here.
        return $result
    }
    finally {
        if ($process) { $process.Dispose() }
    }
}

function Get-WslDistros {
    $result = Invoke-WslQuery -Arguments '-l -q'
    if ($result.ExitCode -ne 0) { return @() }
    return @($result.Output | ForEach-Object { ($_ -replace "`0", '').Trim() } | Where-Object { $_ })
}

function Get-WslDistroVersion {
    param([Parameter(Mandatory=$true)][string]$Name)

    $result = Invoke-WslQuery -Arguments '-l -v'
    if ($result.ExitCode -ne 0) { return $null }

    foreach ($line in $result.Output) {
        $clean = (($line -replace "`0", '').Trim() -replace '^\*\s*', '')
        if (-not $clean) { continue }

        # The target distro name is Ubuntu, so whitespace token parsing is safe here.
        $parts = @($clean -split '\s+' | Where-Object { $_ })
        if ($parts.Count -ge 2 -and $parts[0] -eq $Name -and $parts[-1] -match '^[12]$') {
            return [int]$parts[-1]
        }
    }

    return $null
}

function Test-WindowsOptionalFeatureEnabled {
    param([Parameter(Mandatory=$true)][string]$FeatureName)

    try {
        # Win32_OptionalFeature.InstallState:
        # 1 = Enabled, 2 = Disabled, 3 = Absent, 4 = Unknown.
        # WMI/CIM is used here because this check must also work before UAC elevation.
        $escapedName = $FeatureName.Replace("'", "''")
        $feature = Get-CimInstance -ClassName Win32_OptionalFeature -Filter "Name='$escapedName'" -ErrorAction Stop
        if ($null -eq $feature) {
            return $false
        }
        return ([int]$feature.InstallState -eq 1)
    }
    catch {
        # If we cannot prove that the prerequisite is enabled, do not skip the
        # administrator repair path.
        return $false
    }
}

function Test-WslDistroLaunchable {
    param([Parameter(Mandatory=$true)][string]$Name)

    # Do not rely on PowerShell's $LASTEXITCODE here. Capture wsl.exe's process
    # exit code directly so failures such as 0xffffffff / HCS errors cannot be
    # mistaken for a successful health probe.
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'wsl.exe'
    $psi.Arguments = "-d $Name -u root -- true"
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi

    try {
        if (-not $process.Start()) {
            return $false
        }

        $stdout = $process.StandardOutput.ReadToEnd()
        $stderr = $process.StandardError.ReadToEnd()
        $process.WaitForExit()

        return ($process.ExitCode -eq 0)
    }
    catch {
        return $false
    }
    finally {
        if ($process) {
            $process.Dispose()
        }
    }
}

function Get-WindowsUpdateStatus {
    # Read-only snapshot of Windows Update / servicing activity. Enabling a
    # Windows feature queues behind Windows Update, so check this first.
    $status = [ordered]@{
        PendingReboot      = @()
        WuRebootRequired   = $null
        WuInstallerBusy    = $null
        ServicingProcesses = @()
        TiWorker           = @()
    }

    $rebootKeys = @(
        @{ Path = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending'; Label = 'CBS RebootPending' },
        @{ Path = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootInProgress'; Label = 'CBS RebootInProgress' },
        @{ Path = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\PackagesPending'; Label = 'CBS PackagesPending' },
        @{ Path = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired'; Label = 'Windows Update RebootRequired' }
    )
    foreach ($key in $rebootKeys) {
        try {
            if (Test-Path -LiteralPath $key.Path) { $status.PendingReboot += $key.Label }
        } catch {}
    }

    # SessionsPending exists on healthy systems too; only a non-zero
    # Exclusive value means a servicing session is waiting for a restart.
    try {
        $sessions = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\SessionsPending' -ErrorAction Stop
        $exclusive = $sessions.PSObject.Properties['Exclusive']
        if ($exclusive -and [int]$exclusive.Value -ne 0) {
            $status.PendingReboot += "CBS SessionsPending (Exclusive=$($exclusive.Value))"
        }
    } catch {}

    try { $status.WuRebootRequired = [bool](New-Object -ComObject 'Microsoft.Update.SystemInfo').RebootRequired } catch {}
    try { $status.WuInstallerBusy = [bool](New-Object -ComObject 'Microsoft.Update.Installer').IsBusy } catch {}

    # DismHost / dism mean another DISM operation is running (for example a
    # feature enablement left over from an interrupted run).
    $status.ServicingProcesses = @(Get-Process -Name 'DismHost', 'dism' -ErrorAction SilentlyContinue |
        ForEach-Object { "$($_.ProcessName) (PID $($_.Id))" })

    # TiWorker is informational only. The Get-WindowsOptionalFeature query
    # this installer runs just before the check starts TiWorker itself, and it
    # then idles for minutes, so its presence does not mean Windows is busy.
    $status.TiWorker = @(Get-Process -Name 'TiWorker' -ErrorAction SilentlyContinue |
        ForEach-Object { "TiWorker (PID $($_.Id))" })

    return [pscustomobject]$status
}

function Test-WindowsUpdateReady {
    # Prints the Windows Update status and returns $true when it is safe to
    # enable Windows features now.
    Write-Step 'Checking Windows Update status'

    $status = Get-WindowsUpdateStatus
    $pendingText = if (@($status.PendingReboot).Count -gt 0) { @($status.PendingReboot) -join ', ' } else { 'none' }
    $processText = if (@($status.ServicingProcesses).Count -gt 0) { @($status.ServicingProcesses) -join ', ' } else { 'none' }
    $tiWorkerText = if (@($status.TiWorker).Count -gt 0) { @($status.TiWorker) -join ', ' } else { 'none' }
    Write-Host "  Pending restart keys       : $pendingText" -ForegroundColor DarkGray
    Write-Host "  Windows Update restart req.: $($status.WuRebootRequired)" -ForegroundColor DarkGray
    Write-Host "  Windows Update installing  : $($status.WuInstallerBusy)" -ForegroundColor DarkGray
    Write-Host "  DISM processes             : $processText" -ForegroundColor DarkGray
    Write-Host "  TiWorker (info only)       : $tiWorkerText" -ForegroundColor DarkGray

    $needsRestart = (@($status.PendingReboot).Count -gt 0) -or ($status.WuRebootRequired -eq $true)
    $wuInstalling = ($status.WuInstallerBusy -eq $true)
    $servicingActive = (@($status.ServicingProcesses).Count -gt 0)

    # A DISM host can linger briefly after its session closes. When that is
    # the only signal, wait for it instead of stopping at once.
    if ($servicingActive -and -not $needsRestart -and -not $wuInstalling) {
        Write-Host '  DISM の処理の終了を待っています... / Waiting for the DISM operation to finish...' -ForegroundColor DarkGray
        $stopwatch = [Diagnostics.Stopwatch]::StartNew()
        $nextReport = $ServicingWaitReportSeconds
        while ($servicingActive -and $stopwatch.Elapsed.TotalSeconds -lt $ServicingWaitSeconds) {
            Start-Sleep -Seconds 5
            $processes = @((Get-WindowsUpdateStatus).ServicingProcesses)
            $servicingActive = ($processes.Count -gt 0)
            if ($servicingActive -and $stopwatch.Elapsed.TotalSeconds -ge $nextReport) {
                Write-Host ("  {0:mm\:ss} 経過 / elapsed: {1}" -f $stopwatch.Elapsed, ($processes -join ', ')) -ForegroundColor DarkGray
                $nextReport += $ServicingWaitReportSeconds
            }
        }
    }

    if (-not $needsRestart -and -not $wuInstalling -and -not $servicingActive) {
        Write-Ok 'Windows Update is idle'
        return $true
    }

    Write-Host ''
    if ($wuInstalling) {
        Write-Host '[Windows Update] 更新プログラムの処理中です。' -ForegroundColor Yellow
        Write-Host '[Windows Update] Windows Update is currently installing or processing updates.' -ForegroundColor Yellow
    }
    elseif ($servicingActive) {
        Write-Host '[Windows] 別の DISM の処理 (Windows の機能の変更など) が実行中です。' -ForegroundColor Yellow
        Write-Host '[Windows] Another DISM operation (such as a Windows feature change) is still running.' -ForegroundColor Yellow
        Write-Host '          以前のセットアップで始めた機能の有効化が、裏で続いている場合があります。' -ForegroundColor DarkGray
        Write-Host '          A feature enablement started by an earlier setup run may still be running.' -ForegroundColor DarkGray
    }
    if ($needsRestart) {
        Write-Host '[Windows Update] 更新を完了するためにWindowsの再起動が必要な状態です。' -ForegroundColor Yellow
        Write-Host '[Windows Update] Windows needs a restart to finish installing updates.' -ForegroundColor Yellow
    }
    Write-Host ''
    Write-Host '先に Windows Update を完了してください。' -ForegroundColor Yellow
    Write-Host '  1. 設定 > Windows Update を開き、更新のダウンロード・インストールが終わるまで待つ' -ForegroundColor Yellow
    Write-Host '  2. 「再起動が必要です」と表示されたら再起動する' -ForegroundColor Yellow
    Write-Host '  3. 「最新の状態です」になったら、BNL-Setup.bat をもう一度実行する' -ForegroundColor Yellow
    Write-Host 'Please complete Windows Update first.' -ForegroundColor Yellow
    Write-Host '  1. Open Settings > Windows Update and wait until downloads and installs finish' -ForegroundColor Yellow
    Write-Host '  2. Restart Windows if it says a restart is required' -ForegroundColor Yellow
    Write-Host '  3. When it shows "You are up to date", run BNL-Setup.bat again' -ForegroundColor Yellow
    return $false
}

function Read-WindowsUpdateAction {
    Write-Host ''
    Write-Host '  1) 中止する (推奨・既定) / Stop now (recommended, default)' -ForegroundColor White
    Write-Host '  2) 無視して続行する / Ignore and continue' -ForegroundColor White
    Write-Host '     Windows Update の完了を待たずに機能の有効化を始めます。長時間止まる場合があります。' -ForegroundColor DarkGray
    Write-Host '     Enables the features without waiting for Windows Update. Setup may stall for a long time.' -ForegroundColor DarkGray
    Write-Host ''

    while ($true) {
        $value = Read-Host 'Select [1]'
        if ([string]::IsNullOrWhiteSpace($value) -or $value.Trim() -eq '1') {
            return 'stop'
        }
        if ($value.Trim() -eq '2') {
            return 'continue'
        }
        Write-Warn 'Select 1 or 2.'
    }
}

function Start-BnlRuntime {
    Write-Step 'Starting Ubuntu and BNL runtime'

    # Merely invoking WSL is enough to wake a stopped distro. Do this explicitly
    # so BNL also works immediately after Windows/WSL has gone idle or restarted.
    Invoke-Native -FilePath 'wsl.exe' -Arguments @('-d', $DistroName, '-u', 'root', '--', 'true')
    Write-Ok "$DistroName is running"

    # Start Docker and the existing BNL compose project inside Ubuntu. The script
    # is transferred as Base64 to avoid PowerShell/native quoting differences.
    $runtimeScript = @'
set -euo pipefail

# Keep WSL alive while BNL is running. WSL does not treat systemd services
# (including Docker) as a user-launched background process for idle lifetime
# purposes, so the distro can otherwise terminate after the installer exits.
KEEPALIVE_PID=/run/bnl-wsl-keepalive.pid
if [ -f "$KEEPALIVE_PID" ] && kill -0 "$(cat "$KEEPALIVE_PID" 2>/dev/null)" 2>/dev/null; then
  :
else
  rm -f "$KEEPALIVE_PID"
  nohup bash -lc 'exec -a bnl-wsl-keepalive sleep infinity' \
    >/var/log/bnl-wsl-keepalive.log 2>&1 </dev/null &
  echo $! > "$KEEPALIVE_PID"
fi

if command -v systemctl >/dev/null 2>&1 && [ "$(ps -p 1 -o comm= 2>/dev/null || true)" = "systemd" ]; then
  systemctl start docker
else
  if ! docker info >/dev/null 2>&1; then
    if command -v service >/dev/null 2>&1; then
      service docker start >/dev/null 2>&1 || true
    fi
  fi
fi

for _ in $(seq 1 30); do
  if docker info >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

docker info >/dev/null 2>&1

if [ -d /opt/bnl ]; then
  cd /opt/bnl
  docker compose up -d
fi
'@

    $runtimeEncoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($runtimeScript))
    $runtimeCommand = "printf '%s' '$runtimeEncoded' | base64 -d | bash"
    Invoke-Native -FilePath 'wsl.exe' -Arguments @('-d', $DistroName, '-u', 'root', '--', 'bash', '-lc', $runtimeCommand)

    Write-Ok 'Ubuntu keepalive is active'
    Write-Ok 'Docker and BNL runtime are running'
}

try {
    Write-Step 'Windows installer'

    $LocalInstallerPath = Stage-LocalInstaller
    $isAdmin = Test-IsAdministrator

    # Check the Windows prerequisites independently of distro registration.
    # A distro can remain listed as VERSION 2 after these features are disabled.
    $wslFeatureEnabled = Test-WindowsOptionalFeatureEnabled -FeatureName 'Microsoft-Windows-Subsystem-Linux'
    $vmPlatformEnabled = Test-WindowsOptionalFeatureEnabled -FeatureName 'VirtualMachinePlatform'

    $existingDistros = Get-WslDistros
    $existingUbuntuVersion = $null
    $existingUbuntuLaunchable = $false

    if ($existingDistros -contains $DistroName) {
        $existingUbuntuVersion = Get-WslDistroVersion -Name $DistroName

        # Only attempt a VM launch probe when the required Windows features are
        # actually enabled. This avoids trusting stale WSL registration state.
        if (
            ($existingUbuntuVersion -eq 2) -and
            $wslFeatureEnabled -and
            $vmPlatformEnabled
        ) {
            $existingUbuntuLaunchable = Test-WslDistroLaunchable -Name $DistroName
        }
    }

    $canContinueWithoutAdmin = (
        ($existingDistros -contains $DistroName) -and
        ($existingUbuntuVersion -eq 2) -and
        $wslFeatureEnabled -and
        $vmPlatformEnabled -and
        $existingUbuntuLaunchable
    )

    if (-not $isAdmin -and -not $canContinueWithoutAdmin) {
        Write-Host 'Windows administrator privileges are required for the initial WSL2 setup.' -ForegroundColor Yellow
        Write-Host 'Requesting UAC elevation...' -ForegroundColor Yellow
        try {
            $argLine = "-NoProfile -ExecutionPolicy Bypass -File `"$LocalInstallerPath`""
            Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Verb RunAs -ArgumentList $argLine
            return
        }
        catch {
            Write-Warn 'Automatic UAC elevation was blocked by Windows.'
            Write-Host 'Open PowerShell with "Run as administrator" and run: powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${LocalInstallerPath}"' -ForegroundColor Yellow
            throw
        }
    }

    New-Item -Path $StateDir -ItemType Directory -Force | Out-Null
    try {
        Start-Transcript -Path $LogPath -Append -Force | Out-Null
        $TranscriptStarted = $true
    } catch {
        # Logging must never prevent installation.
    }
    if ($isAdmin) {
        Write-Ok 'Administrator privileges confirmed'

        if (-not $wslFeatureEnabled) {
            Write-Warn 'Windows Subsystem for Linux feature is not enabled.'
        }
        if (-not $vmPlatformEnabled) {
            Write-Warn 'Virtual Machine Platform feature is not enabled.'
        }
        if (
            ($existingDistros -contains $DistroName) -and
            ($existingUbuntuVersion -eq 2) -and
            $wslFeatureEnabled -and
            $vmPlatformEnabled -and
            (-not $existingUbuntuLaunchable)
        ) {
            Write-Warn 'Ubuntu is registered as WSL2, but the WSL2 VM cannot currently start.'
        }

        if ((-not $wslFeatureEnabled) -or (-not $vmPlatformEnabled) -or (-not $existingUbuntuLaunchable)) {
            Write-Warn 'WSL2 prerequisites will be checked and repaired.'
        }
    } else {
        Write-Ok 'WSL2 Windows features are enabled'
        Write-Ok 'Existing and launchable WSL2 Ubuntu detected; Windows administrator elevation is not required'
    }
    Write-Host "Log: $LogPath" -ForegroundColor DarkGray

    $build = [Environment]::OSVersion.Version.Build
    if ($build -lt 19041) {
        throw "Windows build $build is too old. Windows 10 version 2004 (build 19041) or later is required."
    }
    Write-Ok "Windows build $build"

    if ($isAdmin) {
        # ---------------------------------------------------------------------
        # Enable WSL2 prerequisites.
        # ---------------------------------------------------------------------
        Write-Step 'Checking WSL2 Windows features'

        $wslFeatureNames = @('Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform')
        $featuresToEnable = @($wslFeatureNames | Where-Object {
            (Get-WindowsOptionalFeature -Online -FeatureName $_).State -ne 'Enabled'
        })

        # Enabling a feature while Windows Update is busy or waiting for a
        # restart can stall indefinitely. Stop early with clear guidance.
        if ($featuresToEnable.Count -gt 0) {
            Write-Host "Features to enable: $($featuresToEnable -join ', ')"
            if (-not (Test-WindowsUpdateReady)) {
                if ((Read-WindowsUpdateAction) -eq 'stop') {
                    Write-Host ''
                    Write-Host "Log: $LogPath" -ForegroundColor DarkGray
                    if ($TranscriptStarted) {
                        try { Stop-Transcript | Out-Null } catch {}
                        $TranscriptStarted = $false
                    }
                    Write-Host 'Press Enter to close this window.' -ForegroundColor Yellow
                    [void](Read-Host)
                    return
                }
                Write-Warn 'Continuing without waiting for Windows Update (selected by user).'
            }
        }

        $rebootRequired = $false
        foreach ($featureName in $wslFeatureNames) {
            $feature = Get-WindowsOptionalFeature -Online -FeatureName $featureName
            if ($feature.State -ne 'Enabled') {
                Write-Host "Enabling $featureName ..."
                Enable-WindowsOptionalFeature -Online -FeatureName $featureName -All -NoRestart | Out-Null
                $rebootRequired = $true
            } else {
                Write-Ok "$featureName enabled"
            }
        }

        if ($rebootRequired) {
            Register-ResumeAfterReboot
            Write-Host ''
            Write-Host 'WSL2 prerequisites were enabled.' -ForegroundColor Green
            Write-Host 'Windows must restart once. The BNL installer will resume after sign-in.' -ForegroundColor Yellow
            Write-Host 'Restarting in 15 seconds. Run "shutdown /a" to cancel.' -ForegroundColor Yellow
            shutdown.exe /r /t 15 /c "BNL setup will continue after restart."
            return
        }

        # ---------------------------------------------------------------------
        # Update/install WSL runtime.
        # ---------------------------------------------------------------------
        Write-Step 'Preparing WSL2'

        try {
            & wsl.exe --update --web-download | Out-Host
            if ($LASTEXITCODE -ne 0) { throw 'wsl --update failed' }
        } catch {
            Write-Warn 'WSL update could not be completed; continuing with the installed WSL runtime.'
        }

        try {
            Invoke-Native -FilePath 'wsl.exe' -Arguments @('--set-default-version', '2')
        } catch {
            Write-Warn 'Could not set the global default WSL version to 2. Continuing.'
        }

        # ---------------------------------------------------------------------
        # Install Ubuntu when necessary.
        # ---------------------------------------------------------------------
        Write-Step "Checking WSL distribution: $DistroName"

        $distros = Get-WslDistros
        if ($distros -notcontains $DistroName) {
            Write-Host "Installing $DistroName without launching its interactive first-run wizard..."
            & wsl.exe --install -d $DistroName --no-launch --web-download
            if ($LASTEXITCODE -ne 0) {
                Write-Warn 'Web-download install failed; retrying with the standard source.'
                Invoke-Native -FilePath 'wsl.exe' -Arguments @('--install', '-d', $DistroName, '--no-launch')
            }
        } else {
            Write-Ok "$DistroName already installed"
        }

    } else {
        Write-Step 'Using existing WSL2 environment'
        Write-Ok "$DistroName is already installed as WSL2"
        Write-Host 'Skipping Windows feature changes and WSL installation/update steps.' -ForegroundColor DarkGray
        $distros = $existingDistros
    }

    # Initialize the distro as root. This avoids the Ubuntu username/password wizard.
    # IMPORTANT: pass native arguments as an explicit array. PowerShell functions can
    # otherwise reinterpret tokens such as -d / -u and shift WSL arguments.
    Write-Host 'Initializing Ubuntu as root...'
    Invoke-Native -FilePath 'wsl.exe' -Arguments @('-d', $DistroName, '-u', 'root', '--', 'true')

    # Convert only when the distro is actually WSL1.
    # Calling --set-version on an already-WSL2 distro can return
    # WSL_E_VM_MODE_INVALID_STATE on some current WSL builds even though
    # the distro is already at the requested version.
    $distroVersion = Get-WslDistroVersion -Name $DistroName
    if ($distroVersion -eq 2) {
        Write-Ok "$DistroName is already WSL2; conversion skipped"
    } else {
        if ($distroVersion -eq 1) {
            Write-Host "Converting $DistroName from WSL1 to WSL2..."
        } else {
            Write-Warn "Could not determine $DistroName WSL version. Verifying/converting to WSL2..."
        }

        # Make sure no VM instance is in a transitional/running state before conversion.
        # Terminating a distro that is not running writes to stderr, which would
        # abort the installer under $ErrorActionPreference = 'Stop'.
        try { & wsl.exe --terminate $DistroName 2>$null | Out-Null } catch { }
        Start-Sleep -Seconds 2

        & wsl.exe --set-version $DistroName 2 | Out-Host
        $setVersionExit = $LASTEXITCODE

        # Re-check instead of trusting the exit code alone. Some WSL builds may
        # report a non-zero code when the requested version is already active.
        $verifiedVersion = Get-WslDistroVersion -Name $DistroName
        if ($verifiedVersion -eq 2) {
            Write-Ok "$DistroName is running as WSL2"
        } elseif ($setVersionExit -ne 0) {
            throw "wsl.exe --set-version failed with code $setVersionExit and $DistroName is not confirmed as WSL2"
        } else {
            throw "$DistroName could not be confirmed as WSL2 after conversion"
        }

        # Start it again after a real conversion/verification cycle.
        Invoke-Native -FilePath 'wsl.exe' -Arguments @('-d', $DistroName, '-u', 'root', '--', 'true')
    }

    # systemd is standard on current WSL Ubuntu images. If it is not active,
    # enable only the [boot] systemd option and preserve any existing settings.
    $systemdState = (& wsl.exe -d $DistroName -u root -- bash -lc 'ps -p 1 -o comm= 2>/dev/null || true' | Out-String).Trim()
    if ($systemdState -ne 'systemd') {
        Write-Host 'Enabling systemd inside WSL...'
        $systemdScript = @'
set -e
if [ -f /etc/wsl.conf ]; then
  cp /etc/wsl.conf /etc/wsl.conf.bnl-backup
fi
python3 - <<'PY' 2>/dev/null || true
from pathlib import Path
p=Path('/etc/wsl.conf')
s=p.read_text() if p.exists() else ''
lines=s.splitlines()
out=[]
in_boot=False
seen_boot=False
seen_systemd=False
for line in lines:
    stripped=line.strip()
    if stripped.startswith('[') and stripped.endswith(']'):
        if in_boot and not seen_systemd:
            out.append('systemd=true')
            seen_systemd=True
        in_boot=(stripped.lower()=='[boot]')
        if in_boot: seen_boot=True
        out.append(line)
        continue
    if in_boot and stripped.lower().startswith('systemd='):
        out.append('systemd=true')
        seen_systemd=True
    else:
        out.append(line)
if in_boot and not seen_systemd:
    out.append('systemd=true')
    seen_systemd=True
if not seen_boot:
    if out and out[-1].strip(): out.append('')
    out += ['[boot]', 'systemd=true']
p.write_text('\n'.join(out).rstrip()+'\n')
PY
if ! grep -qi '^systemd=true' /etc/wsl.conf 2>/dev/null; then
  printf '\n[boot]\nsystemd=true\n' >> /etc/wsl.conf
fi
'@
        $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($systemdScript))
        Invoke-Native -FilePath 'wsl.exe' -Arguments @('-d', $DistroName, '-u', 'root', '--', 'bash', '-lc', "echo '$encoded' | base64 -d | bash")
        & wsl.exe --terminate $DistroName | Out-Null
        Start-Sleep -Seconds 2
        Invoke-Native -FilePath 'wsl.exe' -Arguments @('-d', $DistroName, '-u', 'root', '--', 'true')
    }

    # ---------------------------------------------------------------------
    # Choose which BNL branch to install/update before application settings.
    # Reuse the currently checked-out supported branch as the default.
    # ---------------------------------------------------------------------
    $existingBranch = 'feat-empty-block-policy-cf'
    $branchCheckCommand = "if [ -d /opt/bnl/.git ]; then git -C /opt/bnl branch --show-current 2>/dev/null || true; fi"
    try {
        $branchCheck = (& wsl.exe -d $DistroName -u root -- bash -lc $branchCheckCommand 2>$null | Out-String).Trim()
        $supportedBranches = @(
            'main',
            'feat-custom-catapult',
            'feat-empty-block-policy-cf',
            'feat-PQC-custom-catapult',
            'feat-empty-block-policy'
        )
        if ($supportedBranches -contains $branchCheck) {
            $existingBranch = $branchCheck
        }
    } catch {}

    $selectedBranch = Read-BnlBranch -DefaultBranch $existingBranch
    Write-WslTextFile -Text $selectedBranch -LinuxPath '/tmp/bnl-branch'
    Write-Ok "BNL branch selected: $selectedBranch"

    # ---------------------------------------------------------------------
    # Configure BNL bind address before any other BNL application setting.
    # Reuse the current active value as the prompt default when available;
    # otherwise default to the safest local-only binding, 127.0.0.1.
    # ---------------------------------------------------------------------
    $existingBindAddress = '127.0.0.1'
    $bindCheckCommand = "if [ -f /opt/bnl/.env ]; then grep -E '^[[:space:]]*BIND_ADDRESS=' /opt/bnl/.env | tail -n1 | cut -d= -f2-; fi"
    try {
        $bindCheck = (& wsl.exe -d $DistroName -u root -- bash -lc $bindCheckCommand 2>$null | Out-String).Trim()
        $parsedExisting = $null
        if ($bindCheck -and [System.Net.IPAddress]::TryParse($bindCheck, [ref]$parsedExisting) -and
            $parsedExisting.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
            $existingBindAddress = $bindCheck
        }
    } catch {}

    $bindAddress = Read-BnlBindAddress -DefaultAddress $existingBindAddress
    Write-WslTextFile -Text $bindAddress -LinuxPath '/tmp/bnl-bind-address'
    Write-Ok "BIND_ADDRESS accepted: $bindAddress"

    # Use the selected bind address for the Windows-side readiness probe and
    # browser. 0.0.0.0 is a listen address, not a browser destination, so use
    # loopback for local access in that case.
    $BnlAccessHost = if ($bindAddress -eq '0.0.0.0') { '127.0.0.1' } else { $bindAddress }
    $BnlWebUrl = "http://${BnlAccessHost}:5173"
    $BnlProbeUrl = $BnlWebUrl

    # ---------------------------------------------------------------------
    # Configure the BNL administrator password.
    # Fresh installs require a password. Existing installs let the user keep
    # the current password (default) or replace it without ever displaying it.
    # ---------------------------------------------------------------------
    # Remove any stale secret from a previously interrupted installer run before
    # deciding whether a new password should be transferred this time.
    & wsl.exe -d $DistroName -u root -- bash -lc 'rm -f /tmp/bnl-admin-password' | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Could not clear stale BNL admin password state in WSL (exit code $LASTEXITCODE)"
    }

    $existingAdminPassword = $false
    $changeAdminPassword = $false
    $adminCheckCommand = "if [ -f /opt/bnl/.env ] && grep -Eq '^[[:space:]]*ADMIN_PASSWORD=.+$' /opt/bnl/.env; then printf SET; fi"
    $adminCheck = ''
    try {
        $adminCheck = (& wsl.exe -d $DistroName -u root -- bash -lc $adminCheckCommand 2>$null | Out-String).Trim()
    }
    catch {
        # Anything bash writes to stderr (a locale warning from -l, for example)
        # would otherwise abort the installer under $ErrorActionPreference='Stop'.
    }
    if ($adminCheck -eq 'SET') {
        $existingAdminPassword = $true
        $adminAction = Read-BnlAdminPasswordAction
        if ($adminAction -eq 'change') {
            $changeAdminPassword = $true
        } else {
            Write-Ok 'Existing BNL admin password will be kept'
        }
    }

    if ((-not $existingAdminPassword) -or $changeAdminPassword) {
        $adminPassword = Read-BnlAdminPassword
        try {
            # Stream the secret directly to WSL stdin. The password is not placed
            # in argv and is not written to the PowerShell transcript.
            Write-WslTextFile -Text $adminPassword -LinuxPath '/tmp/bnl-admin-password'
            if ($changeAdminPassword) {
                Write-Ok 'New BNL admin password accepted; it will replace the existing password'
            } else {
                Write-Ok 'BNL admin password accepted'
            }
        }
        finally {
            $adminPassword = $null
            [GC]::Collect()
        }
    }

    # ---------------------------------------------------------------------
    # Download and execute Linux bootstrap.
    # ---------------------------------------------------------------------
    Write-Step 'Installing Docker Engine and BNL inside WSL'

    Invoke-WebRequest -UseBasicParsing -Uri $LinuxInstallerUrl -OutFile $LinuxInstallerPath

    # Do not translate a Windows path with wslpath.  PowerShell 5.1 / WSL
    # argument handling can make that fragile.  Instead, transfer the script
    # contents to WSL as Base64 and execute the decoded file there.
    $linuxBootstrapBytes = [System.IO.File]::ReadAllBytes($LinuxInstallerPath)
    $linuxBootstrapBase64 = [Convert]::ToBase64String($linuxBootstrapBytes)

    $bootstrapCommand = "set -euo pipefail; printf '%s' '$linuxBootstrapBase64' | base64 -d > /tmp/bnl-install-wsl.sh; chmod 700 /tmp/bnl-install-wsl.sh; bash /tmp/bnl-install-wsl.sh; rc=`$?; rm -f /tmp/bnl-install-wsl.sh; exit `$rc"

    Invoke-Native -FilePath 'wsl.exe' -Arguments @('-d', $DistroName, '-u', 'root', '--', 'bash', '-lc', $bootstrapCommand)

    # The bootstrap starts BNL itself, but explicitly wake Ubuntu and re-assert
    # Docker/Compose here before probing from Windows. This prevents the common
    # case where WSL has stopped or gone idle between setup and browser launch.
    Start-BnlRuntime

    # ---------------------------------------------------------------------
    # Wait for BNL Web UI and open browser.
    # ---------------------------------------------------------------------
    Write-Step 'Waiting for BNL Web UI'

    $ready = $false
    for ($i = 0; $i -lt 60; $i++) {
        try {
            $response = Invoke-WebRequest -UseBasicParsing -Uri $BnlProbeUrl -TimeoutSec 1
            if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 500) {
                $ready = $true
                break
            }
        } catch {
            Start-Sleep -Seconds 2
        }
    }

    if (-not $ready) {
        Write-Warn "BNL was installed, but $BnlProbeUrl did not become reachable in time."
        Write-Host "Check logs with: wsl -d $DistroName -u root -- bash -lc 'cd /opt/bnl && docker compose logs --tail=200'"
    } else {
        Write-Ok 'BNL Web UI is ready'
        Start-Process $BnlWebUrl
    }

    Remove-ResumeAfterReboot

    Write-Step 'Installation complete'
    Write-Host "BNL: $BnlWebUrl" -ForegroundColor Green
    Write-Host ''
    Write-Host 'Useful commands:'
    Write-Host "  Start : rerun this installer for now (the Start shortcut will be added next)"
    Write-Host "  Stop  : wsl -d $DistroName -u root -- bash -lc 'cd /opt/bnl && docker compose stop; if [ -f /run/bnl-wsl-keepalive.pid ]; then kill `$(cat /run/bnl-wsl-keepalive.pid) 2>/dev/null || true; rm -f /run/bnl-wsl-keepalive.pid; fi'"
    Write-Host "  Logs  : wsl -d $DistroName -u root -- bash -lc 'cd /opt/bnl && docker compose logs -f'"
    Write-Host ''
    Write-Host 'The installer is safe to run again. You can keep or change the existing ADMIN_PASSWORD during setup, and BIND_ADDRESS can also be changed.' -ForegroundColor DarkGray
    if ($TranscriptStarted) {
        try { Stop-Transcript | Out-Null } catch {}
        $TranscriptStarted = $false
    }
}
catch {
    $errorMessage = $_.Exception.Message
    $errorDetail = ($_ | Format-List * -Force | Out-String)

    Write-Host ''
    Write-Host 'BNL installation failed.' -ForegroundColor Red
    Write-Host $errorMessage -ForegroundColor Red
    Write-Host ''
    if ($_.ScriptStackTrace) {
        Write-Host 'Location:' -ForegroundColor DarkYellow
        Write-Host $_.ScriptStackTrace -ForegroundColor DarkYellow
        Write-Host ''
    }

    # Stop the transcript before appending the structured error. Otherwise
    # install.log is still locked by Start-Transcript.
    if ($TranscriptStarted) {
        try { Stop-Transcript | Out-Null } catch {}
        $TranscriptStarted = $false
    }

    try {
        New-Item -Path $StateDir -ItemType Directory -Force | Out-Null
        Add-Content -Path $LogPath -Value "`r`n===== BNL ERROR $(Get-Date -Format o) =====`r`n$errorDetail" -Encoding UTF8
    } catch {}

    Write-Host "Log: $LogPath" -ForegroundColor Yellow
    Write-Host ''
    Write-Host 'Copy the red error above, or run:' -ForegroundColor Yellow
    Write-Host "  Get-Content '$LogPath' -Tail 100" -ForegroundColor White
    Write-Host ''

    # During beta testing, keep the window open so the actual error can be read.
    Write-Host 'Press Enter to close this window.' -ForegroundColor Yellow
    [void](Read-Host)
    return
}
