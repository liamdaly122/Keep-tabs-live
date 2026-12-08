<#
.SYNOPSIS
Starts Chrome (or Edge) with the flags that stop background tabs being throttled.

.DESCRIPTION
Chrome deliberately slows down timers, animation and network activity in tabs you
cannot see. That is what makes a background tab look idle to a website, and it is
the main reason a session times out while you are away. These flags switch that
behaviour off for the browser process they are applied to.

They only take effect when the browser starts fresh. If a browser process is
already running on that profile, Chrome ignores the flags and just opens a window
in the existing process, so this script closes the browser first. It asks the
browser to close gracefully and stops if that does not work; with -Force it ends
the leftover processes instead.

.EXAMPLE
.\Start-Chrome.ps1
.EXAMPLE
.\Start-Chrome.ps1 -Browser edge -Force
#>
[CmdletBinding()]
param(
    [ValidateSet("chrome", "edge")]
    [string] $Browser = "chrome",
    [switch] $Force
)

$ErrorActionPreference = "Stop"

function Find-Browser {
    param([string] $Which)

    $candidates = @()
    if ($Which -eq "chrome") {
        $candidates = @(
            "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
            "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
            "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
        )
    }
    else {
        $candidates = @(
            "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
            "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
            "$env:LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe"
        )
    }

    foreach ($path in $candidates) {
        if ($path -and (Test-Path $path)) { return $path }
    }
    throw "Could not find $Which. Add its path to the candidates list in Find-Browser, in this script."
}

$exe = Find-Browser -Which $Browser

$flags = @(
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,MediaRouter",
    "--autoplay-policy=no-user-gesture-required",
    "--no-first-run",
    "--no-default-browser-check"
)

# the process is named after the executable: chrome.exe or msedge.exe
$processName = [IO.Path]::GetFileNameWithoutExtension($exe)

$running = Get-Process -Name $processName -ErrorAction SilentlyContinue
if ($running) {
    Write-Host "$Browser is already running, so any flags you pass now would be ignored." -ForegroundColor Yellow
    Write-Host "Closing it gracefully. Open tabs come back with Ctrl+Shift+T if anything is lost." -ForegroundColor Yellow
    $running | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.CloseMainWindow() | Out-Null }
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        if (-not (Get-Process -Name $processName -ErrorAction SilentlyContinue)) { break }
    }
    if (Get-Process -Name $processName -ErrorAction SilentlyContinue) {
        if ($Force) {
            Write-Host "$Browser did not close in time. Ending it because -Force was given." -ForegroundColor Yellow
            Get-Process -Name $processName -ErrorAction SilentlyContinue | Stop-Process -Force
            Start-Sleep -Seconds 1
        }
        else {
            Write-Host "$Browser is still running (it may be set to keep running in the background)." -ForegroundColor Red
            Write-Host "Close it by hand, or run this script again with -Force." -ForegroundColor Red
            exit 1
        }
    }
}

Write-Host "Starting $Browser with:" -ForegroundColor Cyan
$flags | ForEach-Object { Write-Host "  $_" }

Start-Process -FilePath $exe -ArgumentList $flags
Write-Host ""
Write-Host "Done. Load the extension once: chrome://extensions -> Developer mode -> Load unpacked ->" -ForegroundColor Green
Write-Host "$PSScriptRoot\KeepTabsAlive"
