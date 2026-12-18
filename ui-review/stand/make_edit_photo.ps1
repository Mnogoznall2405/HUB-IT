Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 800, 500
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::FromArgb(30, 90, 160))
$brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
$font = New-Object System.Drawing.Font('Segoe UI', 40)
$g.DrawString('photo edit test', $font, $brush, 200, 220)
$bmp.Save('C:\Project\HUB-IT-main\ui-review\stand\edit-photo.png')
$g.Dispose()
$bmp.Dispose()
'saved'
