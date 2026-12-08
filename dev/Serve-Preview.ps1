<#
.SYNOPSIS
Serves this folder on http://localhost so dev\preview.html can load the panel.

.DESCRIPTION
Browsers refuse to load JavaScript modules from file://, so the preview needs a
web server. This is a tiny read-only one built on what ships with Windows. It
listens on localhost only and serves nothing outside the project folder.
Press Ctrl+C to stop it.
#>
[CmdletBinding()]
param(
    [int] $Port = 8765,
    [switch] $NoBrowser
)

$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path.TrimEnd("\")
$prefix = "http://localhost:$Port/"

$types = @{
    ".html" = "text/html; charset=utf-8"
    ".css"  = "text/css; charset=utf-8"
    ".js"   = "text/javascript; charset=utf-8"
    ".json" = "application/json; charset=utf-8"
    ".png"  = "image/png"
    ".svg"  = "image/svg+xml"
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($prefix)
$listener.Start()

$address = "${prefix}dev/preview.html"
Write-Host "Preview at $address  (Ctrl+C to stop)" -ForegroundColor Green
if (-not $NoBrowser) { Start-Process $address }

try {
    while ($listener.IsListening) {
        $task = $listener.GetContextAsync()
        while (-not $task.AsyncWaitHandle.WaitOne(250)) { }
        $context = $task.GetAwaiter().GetResult()
        $response = $context.Response
        try {
            $relative = [Uri]::UnescapeDataString($context.Request.Url.AbsolutePath).TrimStart("/").Replace("/", "\")
            $path = [IO.Path]::GetFullPath((Join-Path $root $relative))
            $inside = $path.StartsWith($root + "\", [StringComparison]::OrdinalIgnoreCase)
            if ($inside -and (Test-Path -LiteralPath $path -PathType Leaf)) {
                $bytes = [IO.File]::ReadAllBytes($path)
                $type = $types[[IO.Path]::GetExtension($path).ToLowerInvariant()]
                if (-not $type) { $type = "application/octet-stream" }
                $response.ContentType = $type
                $response.Headers["Cache-Control"] = "no-store"
                $response.ContentLength64 = $bytes.Length
                $response.OutputStream.Write($bytes, 0, $bytes.Length)
            }
            else {
                $response.StatusCode = 404
            }
        }
        catch {
            $response.StatusCode = 500
        }
        finally {
            $response.Close()
        }
    }
}
finally {
    $listener.Stop()
}
