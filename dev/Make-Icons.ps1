<#
.SYNOPSIS
Draws the Keep Tabs Alive icon at every size the manifest needs.

.DESCRIPTION
The icon is a white browser tab on Leeds red with a pulse line through it and a
teal "live" dot. It is drawn as vectors at each size rather than scaled down
from one bitmap, so the 16px toolbar icon stays crisp. Change the shapes or
colours here, run the script, then reload the extension.
#>
[CmdletBinding()]
param(
    [string] $OutDir
)

$ErrorActionPreference = "Stop"
if (-not $OutDir) { $OutDir = Join-Path $PSScriptRoot "..\KeepTabsAlive\icons" }
$OutDir = (Resolve-Path $OutDir).Path
Add-Type -AssemblyName System.Drawing

function New-RoundedRect {
    param([single] $X, [single] $Y, [single] $W, [single] $H, [single] $R)
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $R * 2
    $path.AddArc($X, $Y, $d, $d, 180, 90)
    $path.AddArc($X + $W - $d, $Y, $d, $d, 270, 90)
    $path.AddArc($X + $W - $d, $Y + $H - $d, $d, $d, 0, 90)
    $path.AddArc($X, $Y + $H - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Get-Color {
    param([string] $Hex)
    return [System.Drawing.ColorTranslator]::FromHtml($Hex)
}

foreach ($size in 16, 32, 48, 128) {
    $bitmap = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    # everything below is drawn on a 128 unit grid
    $scale = $size / 128
    $g.ScaleTransform($scale, $scale)
    $small = $size -le 32

    # background tile
    $tile = New-RoundedRect 0 0 128 128 28
    $rect = New-Object System.Drawing.RectangleF 0, 0, 128, 128
    $fill = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, (Get-Color "#DD1F1F"), (Get-Color "#A30000"), 90
    $g.FillPath($fill, $tile)

    # the browser tab: a card with an ear on its top left
    $white = New-Object System.Drawing.SolidBrush (Get-Color "#FFFFFF")
    $ear = New-RoundedRect 16 20 50 34 11
    $card = New-RoundedRect 16 36 96 66 12
    $g.FillPath($white, $ear)
    $g.FillPath($white, $card)

    # pulse line, thicker at toolbar sizes so it survives
    $width = if ($small) { 13 } else { 9 }
    $pen = New-Object System.Drawing.Pen (Get-Color "#C70000"), $width
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $points = [System.Drawing.PointF[]] @(
        (New-Object System.Drawing.PointF 28, 70),
        (New-Object System.Drawing.PointF 44, 70),
        (New-Object System.Drawing.PointF 54, 52),
        (New-Object System.Drawing.PointF 66, 88),
        (New-Object System.Drawing.PointF 76, 62),
        (New-Object System.Drawing.PointF 81, 70),
        (New-Object System.Drawing.PointF 90, 70)
    )
    $g.DrawLines($pen, $points)

    # live dot, with a ring of the tile colour to lift it off the card
    $ring = New-Object System.Drawing.SolidBrush (Get-Color "#A60000")
    $teal = New-Object System.Drawing.SolidBrush (Get-Color "#00B48A")
    $r = if ($small) { 22 } else { 18 }
    $gap = if ($small) { 8 } else { 6 }
    $cx = 102; $cy = 102
    $g.FillEllipse($ring, $cx - $r - $gap, $cy - $r - $gap, 2 * ($r + $gap), 2 * ($r + $gap))
    $g.FillEllipse($teal, $cx - $r, $cy - $r, 2 * $r, 2 * $r)

    $g.Dispose()
    $target = Join-Path $OutDir "icon$size.png"
    $bitmap.Save($target, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
    Write-Host "wrote $target"
}
