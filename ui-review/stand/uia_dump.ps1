# UIA-дамп дерева живого WPF-окна: ControlType + Name + AutomationId.
# Параметры: -Title <подстрока заголовка окна> -OutFile <путь> [-Depth N] [-OnlyNamed]
param(
    [string]$Title = "HUB",
    [string]$OutFile = "C:\Project\HUB-IT-main\ui-review\stand\uia-tree.txt",
    [int]$Depth = 40,
    [switch]$OnlyNamed
)

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Window)

$target = $null
foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)) {
    if ($w.Current.Name -like "*$Title*") { $target = $w; break }
}
if (-not $target) {
    # Фолбэк: окно тестхоста без заголовка HUB — берём любое окно с непустым именем.
    foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)) {
        if ($w.Current.Name) { $target = $w; break }
    }
}
if (-not $target) { "NO WINDOW MATCHING '$Title'"; exit 1 }

$lines = New-Object System.Collections.Generic.List[string]
$lines.Add("WINDOW: " + $target.Current.Name)
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

function Dump($el, [int]$level) {
    if ($level -gt $Depth) { return }
    $c = $el.Current
    $ct = $c.ControlType.ProgrammaticName -replace 'ControlType\.', ''
    $name = $c.Name
    $aid = $c.AutomationId
    if (-not $OnlyNamed -or $name -or $ct -in @('Button','Edit','ListItem','RadioButton','CheckBox','MenuItem','Slider','ProgressBar','TabItem','ComboBox','Text')) {
        $pad = '  ' * [Math]::Min($level, 30)
        $shortName = if ($name.Length -gt 60) { $name.Substring(0,60) + [char]0x2026 } else { $name }
        $lines.Add(("{0}{1} [{2}] name=`"{3}`"" -f $pad, $ct, $aid, $shortName))
    }
    $child = $walker.GetFirstChild($el)
    while ($child) {
        Dump $child ($level + 1)
        $child = $walker.GetNextSibling($child)
    }
}

Dump $target 0
[System.IO.File]::WriteAllLines($OutFile, $lines, [System.Text.Encoding]::UTF8)
"dumped $($lines.Count) rows -> $OutFile"
