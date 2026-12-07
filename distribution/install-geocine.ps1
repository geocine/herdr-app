# Installs the geocine fork of Herdr on Windows: the app and herdr-core,
# both from the fork's latest GitHub release (scripts/fork-release.ps1 makes
# one):
#
#   powershell -c "irm https://raw.githubusercontent.com/geocine/herdr-app/geocine/distribution/install-geocine.ps1 | iex"
#
# Unlike the upstream installer, the core is always installed or replaced
# (the fork's app wants the fork's core: Git Bash folders, reboot restore,
# agents resumed). An hc already there is swapped the planned way (hc update
# --from), so running terminals keep running. The fork's app never updates
# itself or the core from upstream.
#
# With Git Bash installed (and HERDR_NO_GIT_BASH unset), it also makes Git
# Bash the core's shell when the core has no `shell` yet, and adds the
# folder report (OSC 9;9) to ~/.bashrc when it isn't there.
#
# HERDR_FORK_URL downloads from elsewhere (a folder, for tests: file:///C:/...);
# HERDR_CLOSE=yes|no answers, without asking, whether a running Herdr may be closed
# when its core can't be swapped live (Windows refusing to run it from PowerShell).
# HERDR_INSTALL_ROOT installs into another folder than %LOCALAPPDATA%\Programs
# and then leaves PATH, the Start menu and Git Bash alone (tests).

# Its own scope: under `irm | iex` it would otherwise set the caller's variables.
& {
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# throw, not exit: under `irm | iex`, exit would close the person's window.
function Fail($why) { throw "herdr: $why" }

$repo = "geocine/herdr-app"
# Each file's API address, by name: the way in when github.com's download links fail.
$assets = @{}
$from = if ($env:HERDR_FORK_URL) { $env:HERDR_FORK_URL.TrimEnd("/") } else {
    # One release for all files: GitHub caches each file's `latest` redirect
    # on its own, so right after a release they can point at different ones.
    $release = Invoke-RestMethod "https://api.github.com/repos/$repo/releases/latest" -Headers @{ "User-Agent" = "herdr-fork-installer" }
    $tag = $release.tag_name
    if (-not $tag) { Fail "no release of $repo found" }
    foreach ($a in $release.assets) { $assets[$a.name] = $a.url }
    Write-Host "Release $tag"
    "https://github.com/$repo/releases/download/$tag"
}
$test = [bool]$env:HERDR_INSTALL_ROOT
$root = if ($test) { $env:HERDR_INSTALL_ROOT } else { Join-Path $env:LOCALAPPDATA "Programs" }
$appDir = Join-Path $root "herdr-app"
$coreDir = Join-Path $root "herdr-core"
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if ($arch -ne "AMD64") { Fail "no build for $arch Windows (x64 only)" }
$appFile = "herdr-app-windows-x86_64.tar.gz"
$coreFile = "herdr-core-windows-x86_64.zip"
# Windows' own tar: Git Bash's, often first on PATH, takes C:\ for a remote host and can't open zips.
$tar = Join-Path $env:SystemRoot "System32\tar.exe"
if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue) -or -not (Test-Path $tar)) {
    Fail "needs curl.exe and tar.exe (Windows 10 1803 or newer)"
}

function Sha256($file) {
    # .NET, not Get-FileHash: that one fails when PowerShell 7 starts 5.1.
    $stream = [IO.File]::OpenRead($file)
    try { -join ([Security.Cryptography.SHA256]::Create().ComputeHash($stream) | ForEach-Object { $_.ToString("x2") }) } finally { $stream.Close() }
}

# Adds a folder to the user PATH, keeping %VARIABLES% unexpanded and the value's type.
function Add-ToPath($dir) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
    $raw = [string]$key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $listed = $raw -split ";" | Where-Object { $_.Trim().TrimEnd("\") -ieq $dir.TrimEnd("\") }
    if (-not $listed) {
        $kind = if ($key.GetValueNames() -contains "Path") { $key.GetValueKind("Path") } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
        $key.SetValue("Path", $(if ($raw) { "$($raw.TrimEnd(';'));$dir" } else { $dir }), $kind)
        # Setting any user variable tells running programs the environment changed.
        [Environment]::SetEnvironmentVariable("HERDR_INSTALLING", "1", "User")
        [Environment]::SetEnvironmentVariable("HERDR_INSTALLING", $null, "User")
    }
    $key.Close()
    if (($env:Path -split ";") -notcontains $dir) { $env:Path += ";$dir" }
}

# Gets a file out of the way: deleted, or, while it runs (Windows can't delete a running exe),
# renamed to `<name>.old-<time>`. Earlier ones go once nothing runs them any more.
function Remove-Aside($file) {
    Get-ChildItem "$file.old-*" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    if (Test-Path $file) {
        try { Remove-Item -Force $file } catch { Rename-Item $file ("$(Split-Path -Leaf $file).old-" + (Get-Date -Format "yyyyMMddHHmmss")) }
    }
}

# This install's own processes, by where their exe is: never another copy of Herdr.
function Get-Ours($names, $dir) {
    Get-Process $names -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith("$dir\", [StringComparison]::OrdinalIgnoreCase) }
}

# Closes this install's Herdr: the window asked to close (it saves what it has), then the core
# stopped. Its terminals end with it and are brought back on the next start.
function Stop-Herdr {
    foreach ($p in Get-Ours "herdr-app" $appDir) { [void]$p.CloseMainWindow() }
    $until = (Get-Date).AddSeconds(10)
    while ((Get-Ours "herdr-app" $appDir) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 250 }
    Get-Ours "herdr-app" $appDir | Stop-Process -Force -ErrorAction SilentlyContinue
    Get-Ours "herdr-core", "hc", "OpenConsole" $coreDir | Stop-Process -Force -ErrorAction SilentlyContinue
    $until = (Get-Date).AddSeconds(10)
    while ((Get-Ours "herdr-app", "herdr-core", "hc", "OpenConsole" $root) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 250 }
    Write-Host "Herdr closed."
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) "herdr-fork-install-$PID"
New-Item -ItemType Directory -Force $tmp | Out-Null
try {
    Write-Host "Downloading Herdr (geocine fork)..."
    foreach ($f in "SHA256SUMS", $appFile, $coreFile) {
        curl.exe -fsL "$from/$f" -o "$tmp\$f"
        # github.com's download links sometimes fail (504) while the API serves the same file.
        if ($LASTEXITCODE -and $assets[$f]) {
            curl.exe -fsSL -H "Accept: application/octet-stream" -H "User-Agent: herdr-fork-installer" $assets[$f] -o "$tmp\$f"
        }
        if ($LASTEXITCODE) { Fail "cannot download $from/$f" }
    }
    $sums = @{}
    foreach ($line in Get-Content "$tmp\SHA256SUMS") {
        $hash, $name = $line -split "\s+\*?", 2
        if ($name) { $sums[$name.Trim()] = $hash.ToLower() }
    }
    foreach ($f in $appFile, $coreFile) {
        if (-not $sums[$f]) { Fail "SHA256SUMS has no line for $f" }
        if ((Sha256 "$tmp\$f") -ne $sums[$f]) { Fail "$f is damaged (checksum mismatch); try again" }
    }

    # The core first: the app finds it when it opens.
    New-Item -ItemType Directory -Force "$tmp\core" | Out-Null
    & $tar -xf "$tmp\$coreFile" -C "$tmp\core"
    $new = "$tmp\core\herdr-core.exe"
    if ($LASTEXITCODE -or -not (Test-Path "$tmp\core\conpty\conpty.dll")) { Fail "the download holds no complete herdr-core" }
    # A quick run, not a requirement: the checksum already vouches for the file. Some PCs let a
    # new unsigned program open from Explorer but not from PowerShell (an antivirus or EDR rule);
    # there the install still goes on, as copying by hand would.
    $runs = $true
    try {
        $version = (& { $ErrorActionPreference = "Continue"; & $new --version 2>$null }) -replace "^hc ", ""
        if ($LASTEXITCODE -or -not $version) { $runs = $false }
    } catch { $runs = $false }
    if (-not $runs) {
        $version = "(version not checked)"
        Write-Warning "Windows would not run herdr-core.exe from PowerShell (often an antivirus holding back a new unsigned program). Installing it anyway; if Herdr can't start its core, allow $coreDir\herdr-core.exe in your antivirus."
    }
    New-Item -ItemType Directory -Force $coreDir | Out-Null
    $core = Join-Path $coreDir "herdr-core.exe"
    $hc = Join-Path $coreDir "hc.exe"
    $swapped = $false
    if (Test-Path $core) {
        # Swapped the planned way, so its terminals keep running.
        # Refused when the core there is newer than the fork's: the fork needs rebuilding on it.
        # Continue: Windows PowerShell turns a program's stderr into errors.
        try {
            $said = & { $ErrorActionPreference = "Continue"; & $core update --from $new 2>&1 | Out-String }
            if ($LASTEXITCODE -and $runs) { Fail "replacing $core with the fork's $version failed: $($said.Trim())" }
            if (-not $LASTEXITCODE) { $swapped = $true; Write-Host "herdr-core updated to $version (fork)." }
        } catch [System.Management.Automation.ApplicationFailedException] { }
    }
    if (-not $swapped) {
        $had = Test-Path $core
        # Without the live swap, a running core keeps its files. With the person's OK, Herdr
        # closes; its terminals come back when it opens again, as after a reboot.
        $stopped = $false
        if ($had -and (Get-Ours "herdr-core", "hc" $coreDir)) {
            Write-Host ""
            Write-Host "Herdr is running, and Windows won't let this installer swap its core live."
            Write-Host "To finish, Herdr and its core close now. Your terminals come back when you open"
            Write-Host "Herdr again, in their folders, and agents resume their conversations."
            # HERDR_CLOSE=yes|no answers for scripts; nobody to ask means no.
            $answer = if ($env:HERDR_CLOSE) { $env:HERDR_CLOSE }
                elseif ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected) { Read-Host "Close Herdr now? [Y/n]" }
                else { "n" }
            if ($answer -match "^\s*n") { Write-Host "Left running: the new core starts with Herdr's next restart." }
            if ($answer -notmatch "^\s*n") { Stop-Herdr; $stopped = $true }
        }
        # A file still running can be renamed but not overwritten: it steps aside and keeps
        # running until Herdr restarts its core; the next install cleans it up.
        foreach ($f in $core, $hc) { Remove-Aside $f }
        foreach ($f in Get-ChildItem -Recurse -File "$tmp\core\conpty") {
            Remove-Aside (Join-Path "$coreDir\conpty" $f.FullName.Substring("$tmp\core\conpty".Length + 1))
        }
        # The folder's contents: copying it onto an existing conpty would nest it.
        Copy-Item -Force "$tmp\core\herdr-core.exe" $coreDir
        New-Item -ItemType Directory -Force "$coreDir\conpty" | Out-Null
        Copy-Item -Recurse -Force "$tmp\core\conpty\*" "$coreDir\conpty"
        if ($stopped) { Write-Host "herdr-core (fork) $version installed. Open Herdr to bring your terminals back." }
        elseif ($had) { Write-Host "herdr-core (fork) $version copied in; it starts with Herdr's next restart." }
        else { Write-Host "herdr-core (fork) $version installed." }
    }
    # Its contents: copying the folder onto an existing one would nest it.
    New-Item -ItemType Directory -Force "$coreDir\THIRD-PARTY-NOTICES" | Out-Null
    Copy-Item -Recurse -Force "$tmp\core\THIRD-PARTY-NOTICES\*" "$coreDir\THIRD-PARTY-NOTICES" -ErrorAction SilentlyContinue
    # hc is the core under its short name: a hard link, made again whenever the core's file was
    # replaced, by a copy or by `update --from` (a link to the old file would keep the old core).
    # Skipped when another hc is first on PATH.
    $ours = (Test-Path $hc) -or (Get-ChildItem "$hc.old-*" -ErrorAction SilentlyContinue)
    if ($test -or $ours -or -not (Get-Command hc -ErrorAction SilentlyContinue)) {
        Remove-Aside $hc
        New-Item -ItemType HardLink -Path $hc -Target $core | Out-Null
    }

    # The app. A running app's folder can be renamed, not deleted: the old
    # one goes now if it can, else on the next install.
    & $tar -xzf "$tmp\$appFile" -C $tmp
    if ($LASTEXITCODE -or -not (Test-Path "$tmp\herdr-app\herdr-app.exe")) { Fail "the download holds no complete app" }
    New-Item -ItemType Directory -Force $root | Out-Null
    Remove-Item -Recurse -Force "$appDir.old" -ErrorAction SilentlyContinue
    if (Test-Path $appDir) { Rename-Item $appDir "$appDir.old" }
    Move-Item "$tmp\herdr-app" $appDir
    Remove-Item -Recurse -Force "$appDir.old" -ErrorAction SilentlyContinue
    Write-Host "Herdr app (fork) installed."

    if (-not $test) {
        $menu = Join-Path ([Environment]::GetFolderPath("Programs")) "Herdr.lnk"
        $link = (New-Object -ComObject WScript.Shell).CreateShortcut($menu)
        $link.TargetPath = Join-Path $appDir "herdr-app.exe"
        $link.WorkingDirectory = $env:USERPROFILE
        $link.Description = "Terminals and coding agents that keep running"
        $link.Save()
        Add-ToPath $coreDir
        Add-ToPath $appDir
    }

    # Git Bash: the core's shell when it has none, and the folder report.
    $bash = Join-Path $env:ProgramFiles "Git\bin\bash.exe"
    if (-not (Test-Path $bash) -and (Get-Command git.exe -ErrorAction SilentlyContinue)) {
        $bash = Join-Path (Split-Path (Split-Path (Get-Command git.exe).Source)) "bin\bash.exe"
    }
    if (-not $test -and -not $env:HERDR_NO_GIT_BASH -and (Test-Path $bash)) {
        $configDir = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { $env:APPDATA }
        $config = Join-Path $configDir "herdr-core\config.toml"
        $text = if (Test-Path $config) { [IO.File]::ReadAllText($config) } else { "" }
        if ($text -notmatch "(?m)^\s*shell\s*=") {
            New-Item -ItemType Directory -Force (Split-Path $config) | Out-Null
            # A top-level key goes before any [table].
            [IO.File]::WriteAllText($config, "shell = ['$bash', '--login', '-i']`n$text")
            Write-Host "Git Bash is now herdr-core's shell ($config)."
        }
        $bashrc = Join-Path $env:USERPROFILE ".bashrc"
        $rc = if (Test-Path $bashrc) { [IO.File]::ReadAllText($bashrc) } else { "" }
        if ($rc -notmatch "__herdr_report_cwd") {
            $hook = @'

# Report the shell's folder to herdr-core (OSC 9;9) on every prompt.
__herdr_report_cwd() {
    if [[ -n "${HC_TERMINAL_ID:-}" ]] && command -v cygpath >/dev/null 2>&1; then
        printf '\033]9;9;%s\033\\' "$(cygpath -w "$(pwd -P)")"
    fi
}
PROMPT_COMMAND="__herdr_report_cwd${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
'@
            # LF only and no BOM: bash chokes on CR.
            [IO.File]::AppendAllText($bashrc, ($hook -replace "`r", "") + "`n", (New-Object Text.UTF8Encoding $false))
            Write-Host "Added the folder report to $bashrc."
        }
    }

    Write-Host "Herdr (geocine fork) is installed. Open it from the Start menu, or run: herdr-app"
    Write-Host "Optional: start herdr-core at login with `"start_core_at_login`": true in ~/.config/herdr-app/settings.json."
} finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
}
