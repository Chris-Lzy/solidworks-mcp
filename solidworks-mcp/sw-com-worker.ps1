$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'
$WarningPreference     = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding  = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom
$OutputEncoding           = $utf8NoBom

$script:swApp = $null
$script:hasInterop = $false
$script:hasSwConst = $false

function Load-SwInteropAssemblies {
    $candidates = @()
    foreach ($regPath in @(
        'HKLM:\SOFTWARE\SolidWorks\SOLIDWORKS 2026\Setup',
        'HKLM:\SOFTWARE\SolidWorks\SOLIDWORKS 2025\Setup',
        'HKLM:\SOFTWARE\SolidWorks\SOLIDWORKS 2024\Setup'
    )) {
        try {
            $folder = (Get-ItemProperty -Path $regPath -ErrorAction SilentlyContinue).'SolidWorks Folder'
            if ($folder) {
                $candidates += (Join-Path $folder 'api\redist')
                $candidates += $folder
            }
        } catch {}
    }
    foreach ($drive in @('C:', 'D:', 'E:', 'F:')) {
        $candidates += "$drive\Program Files\SOLIDWORKS Corp\SOLIDWORKS\api\redist"
        $candidates += "$drive\Program Files\SOLIDWORKS Corp\SOLIDWORKS"
    }

    foreach ($dir in ($candidates | Select-Object -Unique)) {
        try {
            if (-not (Test-Path -LiteralPath $dir -ErrorAction SilentlyContinue)) { continue }
            $sldDll = Join-Path $dir 'SolidWorks.Interop.sldworks.dll'
            $constDll = Join-Path $dir 'SolidWorks.Interop.swconst.dll'
            if ((-not $script:hasInterop) -and (Test-Path -LiteralPath $sldDll -ErrorAction SilentlyContinue)) {
                try {
                    [void][System.Reflection.Assembly]::LoadFrom($sldDll)
                    $script:hasInterop = $true
                } catch {}
            }
            if ((-not $script:hasSwConst) -and (Test-Path -LiteralPath $constDll -ErrorAction SilentlyContinue)) {
                try {
                    [void][System.Reflection.Assembly]::LoadFrom($constDll)
                    $script:hasSwConst = $true
                } catch {}
            }
            if ($script:hasInterop -and $script:hasSwConst) { break }
        } catch {}
    }
}

Load-SwInteropAssemblies

function Invoke-ComMethod {
    param($Obj, [string]$Name, [object[]]$MethodArgs = @())
    if ($null -eq $Obj) { return $null }
    return $Obj.GetType().InvokeMember($Name, [System.Reflection.BindingFlags]::InvokeMethod, $null, $Obj, $MethodArgs)
}

function Get-ComProp {
    param($Obj, [string]$Name)
    if ($null -eq $Obj) { return $null }
    return $Obj.GetType().InvokeMember($Name, [System.Reflection.BindingFlags]::GetProperty, $null, $Obj, $null)
}

function Test-IsAdmin {
    try {
        $id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $p = New-Object System.Security.Principal.WindowsPrincipal($id)
        return $p.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

function Wrap-SwApp {
    param($RawApp)
    return $RawApp
}

function Get-SwApp {
    param([bool]$Launch = $false, [bool]$Visible = $true)
    if ($null -ne $script:swApp) {
        try {
            $null = Invoke-ComMethod $script:swApp 'RevisionNumber'
            return $script:swApp
        } catch {
            $script:swApp = $null
        }
    }

    $errs = @()
    foreach ($progId in @('SldWorks.Application.34', 'SldWorks.Application')) {
        try {
            $raw = [System.Runtime.InteropServices.Marshal]::GetActiveObject($progId)
            if ($null -ne $raw) {
                $script:swApp = Wrap-SwApp $raw
                return $script:swApp
            }
        } catch {
            $errs += ($progId + ': ' + $_.Exception.Message)
        }
    }

    $swProcs = @(Get-Process -Name 'SLDWORKS' -ErrorAction SilentlyContinue)
    if ($Launch) {
        try {
            $raw = New-Object -ComObject 'SldWorks.Application'
            $app = Wrap-SwApp $raw
            try { $app.Visible = $Visible } catch {}
            $script:swApp = $app
            return $script:swApp
        } catch {
            $errs += ('ComObject: ' + $_.Exception.Message)
        }
    }

    if ($swProcs.Count -gt 0) {
        $isAdmin = Test-IsAdmin
        $pids = ($swProcs | ForEach-Object { $_.Id }) -join ','
        throw ("SLDWORKS.exe is running (PID=" + $pids + "), but COM attach failed (worker_is_admin=" + $isAdmin + "). Likely UAC privilege mismatch: run start.bat with the SAME elevation as SOLIDWORKS. Details: " + ($errs -join ' | '))
    }

    throw 'SOLIDWORKS 2026 is not running. Please open SOLIDWORKS first, or call sw_reconnect with launch=true.'
}

function ConvertTo-SafeArray {
    param($Val)
    if ($null -eq $Val) { return ,@() }
    return ,@($Val)
}

function Get-ActiveDoc {
    $app = Get-SwApp
    $doc = Get-ComProp $app 'ActiveDoc'
    if ($null -eq $doc) {
        throw 'No active SOLIDWORKS document.'
    }
    return $doc
}

function Get-DocTypeName {
    param([int]$DocType)
    switch ($DocType) {
        1 { return 'part' }
        2 { return 'assembly' }
        3 { return 'drawing' }
        default { return 'unknown' }
    }
}

function Get-Arg {
    param($ArgsObj, [string]$Name, $Default = $null)
    if ($null -eq $ArgsObj) { return $Default }
    $prop = $ArgsObj.PSObject.Properties[$Name]
    if ($null -eq $prop -or $null -eq $prop.Value) { return $Default }
    return $prop.Value
}

function Select-PlaneOrEntity {
    param($Doc, [string]$PlaneName)
    $ext = $Doc.Extension
    $Doc.ClearSelection2($true)
    if ($ext.SelectByID2($PlaneName, 'PLANE', 0, 0, 0, $false, 0, $null, 0)) {
        return $PlaneName
    }

    $zhFront = (-join @([char]0x524D,[char]0x89C6,[char]0x57FA,[char]0x51C6,[char]0x9762))
    $zhTop   = (-join @([char]0x4E0A,[char]0x89C6,[char]0x57FA,[char]0x51C6,[char]0x9762))
    $zhRight = (-join @([char]0x53F3,[char]0x89C6,[char]0x57FA,[char]0x51C6,[char]0x9762))
    $planeIndexMap = @{
        'front' = 0; 'front plane' = 0; 'xy' = 0; $zhFront = 0
        'top' = 1; 'top plane' = 1; 'xz' = 1; $zhTop = 1
        'right' = 2; 'right plane' = 2; 'yz' = 2; $zhRight = 2
    }
    $key = $PlaneName.Trim().ToLowerInvariant()
    $targetIdx = -1
    if ($planeIndexMap.ContainsKey($key)) {
        $targetIdx = $planeIndexMap[$key]
    }

    $planes = @()
    $feat = $Doc.FirstFeature()
    while ($null -ne $feat) {
        if ($feat.GetTypeName2() -eq 'RefPlane') {
            $planes += $feat.Name
            if ($feat.Name -eq $PlaneName) {
                $null = $feat.Select2($false, 0)
                return $feat.Name
            }
        }
        $feat = $feat.GetNextFeature()
    }

    if ($targetIdx -ge 0 -and $targetIdx -lt $planes.Count) {
        $resolved = $planes[$targetIdx]
        if ($ext.SelectByID2($resolved, 'PLANE', 0, 0, 0, $false, 0, $null, 0)) {
            return $resolved
        }
    }

    if ($ext.SelectByID2($PlaneName, 'FACE', 0, 0, 0, $false, 0, $null, 0)) {
        return $PlaneName
    }

    throw "Unable to select plane: $PlaneName (available planes: $($planes -join ', '))"
}

function Draw-SketchEntities {
    param($Doc, $Entities)
    $sm = $Doc.SketchManager
    $created = @()

    foreach ($e in $Entities) {
        $type = [string](Get-Arg $e 'type' '')
        $construction = [bool](Get-Arg $e 'construction' $false)
        $segs = @()

        switch ($type) {
            'center_rectangle' {
                $cx = [double](Get-Arg $e 'cx' 0) / 1000.0
                $cy = [double](Get-Arg $e 'cy' 0) / 1000.0
                $w  = [double](Get-Arg $e 'width' 50) / 1000.0
                $h  = [double](Get-Arg $e 'height' 50) / 1000.0
                $res = $sm.CreateCenterRectangle($cx, $cy, 0, $cx + ($w / 2.0), $cy + ($h / 2.0), 0)
                if ($null -ne $res) { $segs = @($res) }
            }
            'corner_rectangle' {
                $x1 = [double](Get-Arg $e 'x1' 0) / 1000.0
                $y1 = [double](Get-Arg $e 'y1' 0) / 1000.0
                $x2 = [double](Get-Arg $e 'x2' 50) / 1000.0
                $y2 = [double](Get-Arg $e 'y2' 50) / 1000.0
                $res = $sm.CreateCornerRectangle($x1, $y1, 0, $x2, $y2, 0)
                if ($null -ne $res) { $segs = @($res) }
            }
            'circle' {
                $cx = [double](Get-Arg $e 'cx' 0) / 1000.0
                $cy = [double](Get-Arg $e 'cy' 0) / 1000.0
                $diam = Get-Arg $e 'diameter' $null
                $rad = if ($null -ne $diam) { ([double]$diam / 2.0) / 1000.0 } else { [double](Get-Arg $e 'radius' 10) / 1000.0 }
                $seg = $sm.CreateCircleByRadius($cx, $cy, 0, $rad)
                if ($null -ne $seg) { $segs = @($seg) }
            }
            'line' {
                $x1 = [double](Get-Arg $e 'x1' 0) / 1000.0
                $y1 = [double](Get-Arg $e 'y1' 0) / 1000.0
                $x2 = [double](Get-Arg $e 'x2' 50) / 1000.0
                $y2 = [double](Get-Arg $e 'y2' 0) / 1000.0
                $seg = if ($construction) {
                    $sm.CreateCenterLine($x1, $y1, 0, $x2, $y2, 0)
                } else {
                    $sm.CreateLine($x1, $y1, 0, $x2, $y2, 0)
                }
                if ($null -ne $seg) { $segs = @($seg) }
            }
            'arc' {
                $cx = [double](Get-Arg $e 'cx' 0) / 1000.0
                $cy = [double](Get-Arg $e 'cy' 0) / 1000.0
                $rad = [double](Get-Arg $e 'radius' 10) / 1000.0
                $sxArg = Get-Arg $e 'sx' $null
                $syArg = Get-Arg $e 'sy' $null
                $exArg = Get-Arg $e 'ex' $null
                $eyArg = Get-Arg $e 'ey' $null
                $sx = if ($null -ne $sxArg) { [double]$sxArg / 1000.0 } else { $cx + $rad }
                $sy = if ($null -ne $syArg) { [double]$syArg / 1000.0 } else { $cy }
                $ex = if ($null -ne $exArg) { [double]$exArg / 1000.0 } else { $cx }
                $ey = if ($null -ne $eyArg) { [double]$eyArg / 1000.0 } else { $cy + $rad }
                $dir = [int](Get-Arg $e 'direction' 1)
                if ($dir -ne 1 -and $dir -ne -1) { $dir = 1 }
                $seg = $sm.CreateArc($cx, $cy, 0, $sx, $sy, 0, $ex, $ey, 0, $dir)
                if ($null -ne $seg) { $segs = @($seg) }
            }
            'polygon' {
                $cx = [double](Get-Arg $e 'cx' 0) / 1000.0
                $cy = [double](Get-Arg $e 'cy' 0) / 1000.0
                $rad = [double](Get-Arg $e 'radius' 20) / 1000.0
                $sides = [int](Get-Arg $e 'sides' 6)
                $res = $sm.CreatePolygon($cx, $cy, 0, $cx + $rad, $cy, 0, $sides, $true)
                if ($null -ne $res) { $segs = @($res) }
            }
            default {
                throw "Unsupported sketch entity type: $type"
            }
        }

        if ($construction -and $type -ne 'line') {
            foreach ($s in $segs) {
                try { $s.ConstructionGeometry = $true } catch {}
            }
        }
        $created += [pscustomobject]@{ type = $type; segments = $segs.Count }
    }
    return $created
}

function Find-FeatureByName {
    param($Doc, [string]$Name)
    $feat = $Doc.FirstFeature()
    while ($null -ne $feat) {
        if ($feat.Name -eq $Name) { return $feat }
        $sub = $feat.GetFirstSubFeature()
        while ($null -ne $sub) {
            if ($sub.Name -eq $Name) { return $sub }
            $sub = $sub.GetNextSubFeature()
        }
        $feat = $feat.GetNextFeature()
    }
    return $null
}

function Dispatch-Tool {
    param([string]$Tool, $ArgsObj)

    switch ($Tool) {
        'sw_status' {
            try {
                $app = Get-SwApp
            } catch {
                return [ordered]@{
                    solidworks_running = $false
                    connected = $false
                    interop_loaded = $script:hasInterop
                    error = $_.Exception.Message
                }
            }
            $doc = Get-ComProp $app 'ActiveDoc'
            $docInfo = $null
            if ($null -ne $doc) {
                $cfgName = ''
                try { $cfgName = (Get-ComProp (Get-ComProp $doc 'ConfigurationManager') 'ActiveConfiguration').Name } catch {}
                $docInfo = [ordered]@{
                    title = Invoke-ComMethod $doc 'GetTitle'
                    path = Invoke-ComMethod $doc 'GetPathName'
                    type = Get-DocTypeName ([int](Invoke-ComMethod $doc 'GetType'))
                    dirty = [bool](Invoke-ComMethod $doc 'GetSaveFlag')
                    read_only = [bool](Invoke-ComMethod $doc 'IsOpenedReadOnly')
                    active_configuration = $cfgName
                }
            }
            return [ordered]@{
                solidworks_running = $true
                connected = $true
                interop_loaded = $script:hasInterop
                revision = Invoke-ComMethod $app 'RevisionNumber'
                has_active_document = ($null -ne $doc)
                active_document = $docInfo
                open_document_count = [int](Invoke-ComMethod $app 'GetDocumentCount')
            }
        }

        'sw_reconnect' {
            $script:swApp = $null
            $launch = [bool](Get-Arg $ArgsObj 'launch' $false)
            $visible = [bool](Get-Arg $ArgsObj 'visible' $true)
            $app = Get-SwApp -Launch $launch -Visible $visible
            return [ordered]@{
                connected = $true
                revision = $app.RevisionNumber()
                open_document_count = [int]$app.GetDocumentCount()
            }
        }

        'sw_version_info' {
            $app = Get-SwApp
            return [ordered]@{
                revision = $app.RevisionNumber()
                executable_path = $app.GetExecutablePath()
                default_part_template = $app.GetUserPreferenceStringValue(8)
                default_assembly_template = $app.GetUserPreferenceStringValue(9)
                default_drawing_template = $app.GetUserPreferenceStringValue(10)
                visible = [bool]$app.Visible
            }
        }

        'sw_document_new' {
            $app = Get-SwApp
            $docType = [string](Get-Arg $ArgsObj 'doc_type' 'part')
            $tpl = [string](Get-Arg $ArgsObj 'template_path' '')
            if ([string]::IsNullOrWhiteSpace($tpl)) {
                $prefIdx = switch ($docType) {
                    'part' { 8 }
                    'assembly' { 9 }
                    'drawing' { 10 }
                    default { throw "Invalid doc_type: $docType" }
                }
                $tpl = $app.GetUserPreferenceStringValue($prefIdx)
            }
            $doc = $app.NewDocument($tpl, 0, 0, 0)
            if ($null -eq $doc) { throw "Failed to create $docType using template: $tpl" }
            return [ordered]@{
                created = $true
                title = $doc.GetTitle()
                type = Get-DocTypeName $doc.GetType()
                template = $tpl
            }
        }

        'sw_document_open' {
            $app = Get-SwApp
            $filePath = [string](Get-Arg $ArgsObj 'file_path' '')
            if (-not (Test-Path -LiteralPath $filePath)) { throw "File not found: $filePath" }
            $ext = [System.IO.Path]::GetExtension($filePath).ToLowerInvariant()
            $swType = switch ($ext) {
                '.sldprt' { 1 }
                '.sldasm' { 2 }
                '.slddrw' { 3 }
                default { 1 }
            }
            $opts = 0
            if ([bool](Get-Arg $ArgsObj 'silent' $true)) { $opts = $opts -bor 1 }
            if ([bool](Get-Arg $ArgsObj 'read_only' $false)) { $opts = $opts -bor 2 }
            $cfg = [string](Get-Arg $ArgsObj 'configuration' '')
            [int]$errs = 0
            [int]$warns = 0
            $doc = $app.OpenDoc6($filePath, $swType, $opts, $cfg, [ref]$errs, [ref]$warns)
            if ($null -eq $doc) { throw "OpenDoc6 failed (errors=$errs, warnings=$warns)" }
            return [ordered]@{
                opened = $true
                title = $doc.GetTitle()
                path = $doc.GetPathName()
                type = Get-DocTypeName $doc.GetType()
                errors = $errs
                warnings = $warns
            }
        }

        'sw_document_save' {
            $doc = Get-ActiveDoc
            $opts = if ([bool](Get-Arg $ArgsObj 'silent' $true)) { 1 } else { 0 }
            [int]$errs = 0
            [int]$warns = 0
            $ok = $doc.Save3($opts, [ref]$errs, [ref]$warns)
            return [ordered]@{ saved = [bool]$ok; path = $doc.GetPathName(); errors = $errs; warnings = $warns }
        }

        'sw_document_save_as' {
            $doc = Get-ActiveDoc
            $target = [string](Get-Arg $ArgsObj 'file_path' '')
            $copy = [bool](Get-Arg $ArgsObj 'copy' $false)
            $opts = 1
            if ($copy) { $opts = $opts -bor 2 }
            [int]$errs = 0
            [int]$warns = 0
            $ok = $doc.Extension.SaveAs3($target, 0, $opts, $null, $null, [ref]$errs, [ref]$warns)
            return [ordered]@{ saved = [bool]$ok; target = $target; errors = $errs; warnings = $warns }
        }

        'sw_document_close' {
            $app = Get-SwApp
            $title = [string](Get-Arg $ArgsObj 'title' '')
            if ([string]::IsNullOrWhiteSpace($title)) {
                $doc = Get-ActiveDoc
                $title = $doc.GetTitle()
            }
            $app.CloseDoc($title)
            return [ordered]@{ closed = $true; title = $title }
        }

        'sw_document_list' {
            $app = Get-SwApp
            $docs = $app.GetDocuments()
            $list = @()
            if ($null -ne $docs) {
                foreach ($d in $docs) {
                    $list += [ordered]@{
                        title = $d.GetTitle()
                        path = $d.GetPathName()
                        type = Get-DocTypeName $d.GetType()
                        dirty = [bool]$d.GetSaveFlag()
                        read_only = [bool]$d.IsOpenedReadOnly()
                    }
                }
            }
            return [ordered]@{ count = $list.Count; documents = $list }
        }

        'sw_configuration_list' {
            $doc = Get-ActiveDoc
            $names = ConvertTo-SafeArray $doc.GetConfigurationNames()
            $active = ''
            try { $active = $doc.ConfigurationManager.ActiveConfiguration.Name } catch {}
            return [ordered]@{ active = $active; configurations = $names }
        }

        'sw_configuration_activate' {
            $doc = Get-ActiveDoc
            $name = [string](Get-Arg $ArgsObj 'name' '')
            $create = [bool](Get-Arg $ArgsObj 'create_if_missing' $false)
            $names = ConvertTo-SafeArray $doc.GetConfigurationNames()
            if ($create -and ($names -notcontains $name)) {
                $null = $doc.ConfigurationManager.AddConfiguration2($name, '', '', 0, '', '', $false)
            }
            $ok = $doc.ShowConfiguration2($name)
            return [ordered]@{ activated = [bool]$ok; name = $name }
        }

        'sw_model_tree' {
            $doc = Get-ActiveDoc
            $includeSup = [bool](Get-Arg $ArgsObj 'include_suppressed' $true)
            $items = @()
            $feat = $doc.FirstFeature()
            while ($null -ne $feat) {
                $sup = $false
                try { $sup = [bool]$feat.IsSuppressed() } catch {}
                if ($includeSup -or (-not $sup)) {
                    $errCode = 0
                    [bool]$isFeatWarn = $false
                    try { $errCode = [int]$feat.GetErrorCode2([ref]$isFeatWarn) } catch {}
                    $subs = @()
                    $sf = $feat.GetFirstSubFeature()
                    while ($null -ne $sf) {
                        $subs += [ordered]@{ name = $sf.Name; type = $sf.GetTypeName2() }
                        $sf = $sf.GetNextSubFeature()
                    }
                    $items += [ordered]@{
                        name = $feat.Name
                        type = $feat.GetTypeName2()
                        suppressed = $sup
                        error_code = $errCode
                        sub_features = $subs
                    }
                }
                $feat = $feat.GetNextFeature()
            }
            return [ordered]@{ count = $items.Count; features = $items }
        }

        'sw_model_dimensions' {
            $doc = Get-ActiveDoc
            $filter = [string](Get-Arg $ArgsObj 'feature_filter' '')
            $dims = @()
            $feat = $doc.FirstFeature()
            while ($null -ne $feat) {
                if ([string]::IsNullOrWhiteSpace($filter) -or ($feat.Name -like "*$filter*")) {
                    $dd = $feat.GetFirstDisplayDimension()
                    while ($null -ne $dd) {
                        $d = $dd.GetDimension2(0)
                        if ($null -ne $d) {
                            $dims += [ordered]@{
                                full_name = $d.FullName
                                name = $d.Name
                                feature = $feat.Name
                                value_si = [double]$d.GetSystemValue2('')
                                value_display = [double]$d.Value
                            }
                        }
                        $dd = $feat.GetNextDisplayDimension($dd)
                    }
                }
                $feat = $feat.GetNextFeature()
            }
            return [ordered]@{ count = $dims.Count; dimensions = $dims }
        }

        'sw_model_rebuild_status' {
            $doc = Get-ActiveDoc
            $issues = @()
            $feat = $doc.FirstFeature()
            while ($null -ne $feat) {
                [bool]$isWarn = $false
                $code = 0
                try { $code = [int]$feat.GetErrorCode2([ref]$isWarn) } catch {}
                if ($code -ne 0) {
                    $issues += [ordered]@{
                        feature = $feat.Name
                        type = $feat.GetTypeName2()
                        error_code = $code
                        is_warning = $isWarn
                    }
                }
                $feat = $feat.GetNextFeature()
            }
            return [ordered]@{
                healthy = ($issues.Count -eq 0)
                issue_count = $issues.Count
                issues = $issues
            }
        }

        'sw_model_rebuild' {
            $doc = Get-ActiveDoc
            $force = [bool](Get-Arg $ArgsObj 'force' $false)
            if ($force) {
                $ok = $doc.ForceRebuild3($false)
            } else {
                $ok = $doc.EditRebuild3()
            }
            return [ordered]@{ rebuilt = [bool]$ok; force = $force }
        }

        'sw_model_find' {
            $doc = Get-ActiveDoc
            $q = ([string](Get-Arg $ArgsObj 'query' '')).ToLowerInvariant()
            $matches = @()
            $feat = $doc.FirstFeature()
            while ($null -ne $feat) {
                if ($feat.Name.ToLowerInvariant().Contains($q) -or $feat.GetTypeName2().ToLowerInvariant().Contains($q)) {
                    $matches += [ordered]@{ name = $feat.Name; type = $feat.GetTypeName2() }
                }
                $feat = $feat.GetNextFeature()
            }
            return [ordered]@{ count = $matches.Count; matches = $matches }
        }

        'sw_model_mass' {
            $doc = Get-ActiveDoc
            $mp = $doc.Extension.CreateMassProperty2()
            if ($null -eq $mp) { throw 'CreateMassProperty2 returned null' }
            $com = @($mp.CenterOfMass)
            return [ordered]@{
                mass_kg = [math]::Round([double]$mp.Mass, 6)
                volume_mm3 = [math]::Round([double]$mp.Volume * 1e9, 4)
                surface_area_mm2 = [math]::Round([double]$mp.SurfaceArea * 1e6, 4)
                density_kg_m3 = [math]::Round([double]$mp.Density, 4)
                center_of_mass_mm = if ($com.Count -ge 3) {
                    @([math]::Round($com[0] * 1000, 4), [math]::Round($com[1] * 1000, 4), [math]::Round($com[2] * 1000, 4))
                } else { @() }
            }
        }

        'sw_model_bounding_box' {
            $doc = Get-ActiveDoc
            $t = $doc.GetType()
            $box = if ($t -eq 1) { $doc.GetPartBox($true) } elseif ($t -eq 2) { $doc.GetBox(0) } else { throw 'Bounding box requires part or assembly' }
            $b = @($box)
            if ($b.Count -lt 6) { throw 'Bounding box unavailable (empty geometry)' }
            $dx = [math]::Round(($b[3] - $b[0]) * 1000.0, 4)
            $dy = [math]::Round(($b[4] - $b[1]) * 1000.0, 4)
            $dz = [math]::Round(($b[5] - $b[2]) * 1000.0, 4)
            return [ordered]@{
                size_mm = [ordered]@{ x = $dx; y = $dy; z = $dz }
                min_mm = @([math]::Round($b[0]*1000, 4), [math]::Round($b[1]*1000, 4), [math]::Round($b[2]*1000, 4))
                max_mm = @([math]::Round($b[3]*1000, 4), [math]::Round($b[4]*1000, 4), [math]::Round($b[5]*1000, 4))
            }
        }

        'sw_model_measure' {
            $doc = Get-ActiveDoc
            $e1 = [string](Get-Arg $ArgsObj 'entity1' '')
            $t1 = [string](Get-Arg $ArgsObj 'type1' '')
            $e2 = [string](Get-Arg $ArgsObj 'entity2' '')
            $t2 = [string](Get-Arg $ArgsObj 'type2' '')
            if ($e1 -and $t1) {
                $doc.ClearSelection2($true)
                $null = $doc.Extension.SelectByID2($e1, $t1, 0, 0, 0, $false, 0, $null, 0)
                if ($e2 -and $t2) {
                    $null = $doc.Extension.SelectByID2($e2, $t2, 0, 0, 0, $true, 0, $null, 0)
                }
            }
            $m = $doc.Extension.CreateMeasure()
            $ok = $m.Calculate($null)
            return [ordered]@{
                calculated = [bool]$ok
                distance_mm = [math]::Round([double]$m.Distance * 1000.0, 4)
                angle_deg = [math]::Round([double]$m.Angle * (180.0 / [math]::PI), 4)
                length_mm = [math]::Round([double]$m.Length * 1000.0, 4)
                area_mm2 = [math]::Round([double]$m.Area * 1e6, 4)
                radius_mm = [math]::Round([double]$m.Radius * 1000.0, 4)
                diameter_mm = [math]::Round([double]$m.Diameter * 1000.0, 4)
            }
        }

        'sw_model_materials' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 1) { throw 'Material applies to part documents' }
            $cfg = [string](Get-Arg $ArgsObj 'configuration' '')
            $mat = [string](Get-Arg $ArgsObj 'material_name' '')
            $db  = [string](Get-Arg $ArgsObj 'database' 'solidworks materials.sldmat')
            if (-not [string]::IsNullOrWhiteSpace($mat)) {
                $doc.SetMaterialPropertyName2($cfg, $db, $mat)
            }
            $outDb = ''
            $curMat = $doc.GetMaterialPropertyName2($cfg, [ref]$outDb)
            return [ordered]@{ configuration = $cfg; material = $curMat; database = $outDb }
        }

        'sw_property_list' {
            $doc = Get-ActiveDoc
            $cfg = [string](Get-Arg $ArgsObj 'configuration' '')
            $mgr = $doc.Extension.CustomPropertyManager($cfg)
            $names = ConvertTo-SafeArray $mgr.GetNames()
            $props = @()
            foreach ($n in $names) {
                [string]$val = ''
                [string]$res = ''
                [bool]$wasRes = $false
                $null = $mgr.Get5($n, $false, [ref]$val, [ref]$res, [ref]$wasRes)
                $props += [ordered]@{ name = $n; expression = $val; resolved = $res }
            }
            return [ordered]@{ configuration = $cfg; count = $props.Count; properties = $props }
        }

        'sw_property_set' {
            $doc = Get-ActiveDoc
            $cfg = [string](Get-Arg $ArgsObj 'configuration' '')
            $name = [string](Get-Arg $ArgsObj 'name' '')
            $value = [string](Get-Arg $ArgsObj 'value' '')
            $mgr = $doc.Extension.CustomPropertyManager($cfg)
            $rc = [int]$mgr.Add3($name, 30, $value, 2)
            return [ordered]@{ ok = ($rc -eq 0); result_code = $rc; name = $name; value = $value; configuration = $cfg }
        }

        'sw_equation_list' {
            $doc = Get-ActiveDoc
            $eqMgr = $doc.GetEquationMgr()
            $cnt = [int]$eqMgr.GetCount()
            $list = @()
            for ($i = 0; $i -lt $cnt; $i++) {
                $list += [ordered]@{
                    index = $i
                    equation = $eqMgr.Equation($i)
                    value = $eqMgr.Value($i)
                    global_variable = [bool]$eqMgr.GlobalVariable($i)
                    disabled = [bool]$eqMgr.Disabled($i)
                }
            }
            return [ordered]@{ count = $cnt; equations = $list }
        }

        'sw_equation_set' {
            $doc = Get-ActiveDoc
            $eqMgr = $doc.GetEquationMgr()
            $eq = [string](Get-Arg $ArgsObj 'equation' '')
            $idx = [int](Get-Arg $ArgsObj 'index' -1)
            $res = if ($idx -ge 0) {
                $eqMgr.GetType().InvokeMember('Equation', [System.Reflection.BindingFlags]::SetProperty, $null, $eqMgr, @([int]$idx, [string]$eq))
                $idx
            } else {
                $eqMgr.Add2(-1, $eq, $true)
            }
            $null = $eqMgr.EvaluateAll()
            return [ordered]@{ ok = ($res -ge 0); index = $res; equation = $eq }
        }

        'sw_equation_delete' {
            $doc = Get-ActiveDoc
            $eqMgr = $doc.GetEquationMgr()
            $idx = [int](Get-Arg $ArgsObj 'index' -1)
            $res = $eqMgr.Delete($idx)
            $null = $eqMgr.EvaluateAll()
            return [ordered]@{ deleted = ($res -ge 0); index = $idx }
        }

        'sw_sketch_read' {
            $doc = Get-ActiveDoc
            $sketchName = [string](Get-Arg $ArgsObj 'sketch_name' '')
            $sk = $null
            if (-not [string]::IsNullOrWhiteSpace($sketchName)) {
                $feat = Find-FeatureByName $doc $sketchName
                if ($null -eq $feat) { throw "Sketch not found: $sketchName" }
                $sk = $feat.GetSpecificFeature2()
            } else {
                $sk = $doc.SketchManager.ActiveSketch
            }
            if ($null -eq $sk) { throw 'No active or specified sketch found.' }
            $statusCode = [int]$sk.GetConstrainedStatus()
            $solveText = switch ($statusCode) {
                3 { 'fully_defined' }
                2 { 'under_defined' }
                4 { 'over_defined' }
                5 { 'no_solution' }
                default { "status_$statusCode" }
            }
            $segs = ConvertTo-SafeArray $sk.GetSketchSegments()
            $pts  = ConvertTo-SafeArray $sk.GetSketchPoints2()
            return [ordered]@{
                sketch_name = $sketchName
                solve = $solveText
                constrained_status_code = $statusCode
                segment_count = $segs.Count
                point_count = $pts.Count
            }
        }

        'sw_sketch_create' {
            $doc = Get-ActiveDoc
            if ($null -ne $doc.SketchManager.ActiveSketch) {
                throw 'A sketch is already active; call sw_sketch_close first.'
            }
            $plane = [string](Get-Arg $ArgsObj 'plane' 'Top Plane')
            $entities = @(Get-Arg $ArgsObj 'entities' @())
            $close = [bool](Get-Arg $ArgsObj 'close_sketch' $true)

            $resolvedPlane = Select-PlaneOrEntity $doc $plane
            $doc.SketchManager.InsertSketch($true)
            $created = Draw-SketchEntities $doc $entities
            $activeSk = $doc.SketchManager.ActiveSketch
            $skFeatName = ''
            try { $skFeatName = $doc.SelectionManager.GetSelectedObject6(1, -1).Name } catch {}
            $statusCode = if ($null -ne $activeSk) { [int]$activeSk.GetConstrainedStatus() } else { -1 }
            if ($close) {
                $doc.SketchManager.InsertSketch($true)
            }
            return [ordered]@{
                plane = $resolvedPlane
                sketch_name = $skFeatName
                created_entities = $created
                closed = $close
                constrained_status_code = $statusCode
            }
        }

        'sw_sketch_modify' {
            $doc = Get-ActiveDoc
            $sketchName = [string](Get-Arg $ArgsObj 'sketch_name' '')
            $entities = @(Get-Arg $ArgsObj 'entities' @())
            $close = [bool](Get-Arg $ArgsObj 'close_sketch' $true)
            $feat = Find-FeatureByName $doc $sketchName
            if ($null -eq $feat) { throw "Sketch not found: $sketchName" }
            $null = $feat.Select2($false, 0)
            $doc.EditSketch()
            $created = Draw-SketchEntities $doc $entities
            if ($close) { $doc.SketchManager.InsertSketch($true) }
            return [ordered]@{ sketch_name = $sketchName; added_entities = $created; closed = $close }
        }

        'sw_sketch_close' {
            $doc = Get-ActiveDoc
            $doc.SketchManager.InsertSketch($true)
            $null = $doc.EditRebuild3()
            return [ordered]@{ closed = $true }
        }

        'sw_dimension_set' {
            $doc = Get-ActiveDoc
            $dimName = [string](Get-Arg $ArgsObj 'dimension_name' '')
            $val = [double](Get-Arg $ArgsObj 'value' 0)
            $isAngle = [bool](Get-Arg $ArgsObj 'is_angle' $false)
            $rebuild = [bool](Get-Arg $ArgsObj 'rebuild' $true)
            $dim = $doc.Parameter($dimName)
            if ($null -eq $dim) { throw "Dimension not found: $dimName" }
            $siVal = if ($isAngle) { $val * ([math]::PI / 180.0) } else { $val / 1000.0 }
            $dim.SystemValue = $siVal
            if ($rebuild) { $null = $doc.EditRebuild3() }
            return [ordered]@{
                dimension_name = $dimName
                value = $val
                unit = if ($isAngle) { 'deg' } else { 'mm' }
                rebuilt = $rebuild
            }
        }

        'sw_feature_extrude' {
            $doc = Get-ActiveDoc
            $skName = [string](Get-Arg $ArgsObj 'sketch_name' '')
            $depthM = [double](Get-Arg $ArgsObj 'depth' 10) / 1000.0
            $midPlane = [bool](Get-Arg $ArgsObj 'mid_plane' $false)
            $reverse = [bool](Get-Arg $ArgsObj 'reverse' $false)
            $merge = [bool](Get-Arg $ArgsObj 'merge' $true)
            $draftRad = [double](Get-Arg $ArgsObj 'draft_deg' 0) * ([math]::PI / 180.0)
            $hasDraft = ($draftRad -ne 0)

            if (-not [string]::IsNullOrWhiteSpace($skName)) {
                $doc.ClearSelection2($true)
                $null = $doc.Extension.SelectByID2($skName, 'SKETCH', 0, 0, 0, $false, 0, $null, 0)
            }
            $endCond = if ($midPlane) { 6 } else { 0 }
            $feat = $doc.FeatureManager.FeatureExtrusion3(
                $true, $false, $reverse, $endCond, 0, $depthM, 0,
                $hasDraft, $false, $false, $false, $draftRad, 0,
                $false, $false, $false, $false, $merge, $true, $true, 0, 0, $false
            )
            if ($null -eq $feat) { throw 'FeatureExtrusion3 returned null. Ensure a valid closed sketch is selected.' }
            return [ordered]@{ created = $true; feature = $feat.Name; depth_mm = ($depthM * 1000.0) }
        }

        'sw_feature_extrude_cut' {
            $doc = Get-ActiveDoc
            $skName = [string](Get-Arg $ArgsObj 'sketch_name' '')
            $depthM = [double](Get-Arg $ArgsObj 'depth' 10) / 1000.0
            $throughAll = [bool](Get-Arg $ArgsObj 'through_all' $false)
            $bothDir = [bool](Get-Arg $ArgsObj 'both_directions' $false)
            $flipSide = [bool](Get-Arg $ArgsObj 'flip_side_to_cut' $false)

            if (-not [string]::IsNullOrWhiteSpace($skName)) {
                $doc.ClearSelection2($true)
                $null = $doc.Extension.SelectByID2($skName, 'SKETCH', 0, 0, 0, $false, 0, $null, 0)
            }
            $endCond = if ($throughAll) { 1 } else { 0 }
            $feat = $doc.FeatureManager.FeatureCut4(
                (-not $bothDir), $flipSide, $false, $endCond, $endCond, $depthM, $depthM,
                $false, $false, $false, $false, 0, 0, $false, $false, $false, $false,
                $false, $true, $true, $true, $true, $false, 0, 0, $false, $false
            )
            if ($null -eq $feat) { throw 'FeatureCut4 returned null.' }
            return [ordered]@{ created = $true; feature = $feat.Name; through_all = $throughAll }
        }

        'sw_feature_revolve' {
            $doc = Get-ActiveDoc
            $skName = [string](Get-Arg $ArgsObj 'sketch_name' '')
            $angleRad = [double](Get-Arg $ArgsObj 'angle_deg' 360) * ([math]::PI / 180.0)
            $isCut = [bool](Get-Arg $ArgsObj 'is_cut' $false)
            $merge = [bool](Get-Arg $ArgsObj 'merge' $true)
            if (-not [string]::IsNullOrWhiteSpace($skName)) {
                $doc.ClearSelection2($true)
                $null = $doc.Extension.SelectByID2($skName, 'SKETCH', 0, 0, 0, $false, 0, $null, 0)
            }
            $feat = $doc.FeatureManager.FeatureRevolve2($true, $true, $false, $isCut, $false, $false, 0, 0, $angleRad, 0, $false, $false, 0, 0, 0, 0, 0, $merge, $true, $true)
            if ($null -eq $feat) { throw 'FeatureRevolve2 returned null.' }
            return [ordered]@{ created = $true; feature = $feat.Name }
        }

        'sw_feature_fillet' {
            $doc = Get-ActiveDoc
            $rM = [double](Get-Arg $ArgsObj 'radius' 2) / 1000.0
            $prop = [bool](Get-Arg $ArgsObj 'propagate_tangent' $true)
            $feat = $doc.FeatureManager.FeatureFillet3(195, $rM, 0, 0, 0, 0, 0, $null, $null, $null, $null, $null, $null, $null)
            if ($null -eq $feat) { throw 'FeatureFillet3 returned null. Select edges or faces first.' }
            return [ordered]@{ created = $true; feature = $feat.Name; radius_mm = ($rM * 1000.0); propagate = $prop }
        }

        'sw_feature_chamfer' {
            $doc = Get-ActiveDoc
            $wM = [double](Get-Arg $ArgsObj 'width' 1) / 1000.0
            $angRad = [double](Get-Arg $ArgsObj 'angle_deg' 45) * ([math]::PI / 180.0)
            $feat = $doc.FeatureManager.InsertFeatureChamfer(4, 1, $wM, $angRad, 0, 0, 0, 0)
            if ($null -eq $feat) { throw 'InsertFeatureChamfer returned null. Select edges or faces first.' }
            return [ordered]@{ created = $true; feature = $feat.Name; width_mm = ($wM * 1000.0) }
        }

        'sw_feature_shell' {
            $doc = Get-ActiveDoc
            $tM = [double](Get-Arg $ArgsObj 'thickness' 2) / 1000.0
            $outward = [bool](Get-Arg $ArgsObj 'outward' $false)
            $doc.InsertFeatureShell($tM, $outward)
            return [ordered]@{ created = $true; thickness_mm = ($tM * 1000.0); outward = $outward }
        }

        'sw_feature_hole' {
            $doc = Get-ActiveDoc
            $diamM = [double](Get-Arg $ArgsObj 'diameter' 6) / 1000.0
            $depthM = [double](Get-Arg $ArgsObj 'depth' 10) / 1000.0
            $throughAll = [bool](Get-Arg $ArgsObj 'through_all' $false)
            $endCond = if ($throughAll) { 1 } else { 0 }
            $feat = $doc.FeatureManager.SimpleHole2($diamM, $true, $false, $false, $endCond, 0, $depthM, 0, $false, $false, $false, $false, 0, 0, $false, $false, $false, $false, $true, $true, $true, $true, $false)
            if ($null -eq $feat) { throw 'SimpleHole2 returned null. Select a planar face first.' }
            return [ordered]@{ created = $true; feature = $feat.Name; diameter_mm = ($diamM * 1000.0) }
        }

        'sw_feature_hole_gb' {
            $doc = Get-ActiveDoc
            $holeType = ([string](Get-Arg $ArgsObj 'hole_type' 'tap')).Trim().ToLowerInvariant()
            $size = ([string](Get-Arg $ArgsObj 'size' 'M6')).Trim()
            $depthM = [double](Get-Arg $ArgsObj 'depth' 15) / 1000.0
            $throughAll = [bool](Get-Arg $ArgsObj 'through_all' $false)
            $stdName = ([string](Get-Arg $ArgsObj 'standard' 'GB')).Trim().ToUpperInvariant()

            $swStd = switch ($stdName) {
                'GB' { 13 }
                'ISO' { 8 }
                'ANSI_METRIC' { 1 }
                default { throw "Unsupported standard: $stdName" }
            }
            $swType = switch ($holeType) {
                'counterbore' { 0 }
                'countersink' { 1 }
                'hole' { 2 }
                'tap' { 4 }
                default { throw "Unsupported hole_type: $holeType" }
            }
            $fastenerKey = "$stdName`:$holeType"
            $fastenerMap = @{
                'GB:tap' = 359; 'GB:counterbore' = 361; 'GB:countersink' = 362; 'GB:hole' = 355
                'ISO:tap' = 147; 'ISO:counterbore' = 139; 'ISO:countersink' = 140; 'ISO:hole' = 143
                'ANSI_METRIC:tap' = 43; 'ANSI_METRIC:counterbore' = 33; 'ANSI_METRIC:countersink' = 35; 'ANSI_METRIC:hole' = 39
            }
            $fastenerType = $fastenerMap[$fastenerKey]
            [int16]$endCond = if ($throughAll) { 1 } else { 0 }
            $feat = $doc.FeatureManager.HoleWizard5(
                [int]$swType, [int]$swStd, [int]$fastenerType, [string]$size, $endCond,
                [double]0, [double]$depthM, [double]-1,
                [double]-1, [double]-1, [double]-1, [double]-1, [double]-1, [double]-1,
                [double]-1, [double]-1, [double]-1, [double]-1, [double]-1, [double]-1,
                '', $false, $false, $true, $false, $true, $false
            )
            if ($null -eq $feat) { throw "HoleWizard5 failed for $stdName $size ($holeType). Select a planar face first." }
            return [ordered]@{ created = $true; feature = $feat.Name; standard = $stdName; size = $size; hole_type = $holeType }
        }

        'sw_feature_suppress' {
            $doc = Get-ActiveDoc
            $name = [string](Get-Arg $ArgsObj 'feature_name' '')
            $suppress = [bool](Get-Arg $ArgsObj 'suppress' $true)
            $feat = Find-FeatureByName $doc $name
            if ($null -eq $feat) { throw "Feature not found: $name" }
            $state = if ($suppress) { 0 } else { 1 }
            $ok = $feat.SetSuppression2($state, 2, $null)
            return [ordered]@{ ok = [bool]$ok; feature = $name; suppressed = $suppress }
        }

        'sw_feature_delete' {
            $doc = Get-ActiveDoc
            $name = [string](Get-Arg $ArgsObj 'feature_name' '')
            $delAbs = [bool](Get-Arg $ArgsObj 'delete_absorbed' $false)
            $delCh = [bool](Get-Arg $ArgsObj 'delete_children' $false)
            $feat = Find-FeatureByName $doc $name
            if ($null -eq $feat) { throw "Feature not found: $name" }
            $doc.ClearSelection2($true)
            $selOk = [bool]$feat.Select2($false, 0)
            if (-not $selOk) {
                $doc.ClearSelection2($true)
                return [ordered]@{ deleted = $false; feature = $name; reason = 'Select2 failed; aborted to protect tree selection' }
            }
            # swDeleteSelectionOptions_e: swDelete_Children=1, swDelete_Absorbed=2
            $opts = 0
            if ($delCh) { $opts = $opts -bor 1 }
            if ($delAbs) { $opts = $opts -bor 2 }
            $ok = $doc.Extension.DeleteSelection2($opts)
            $doc.ClearSelection2($true)
            return [ordered]@{ deleted = [bool]$ok; feature = $name }
        }

        'sw_sheetmetal_read' {
            $doc = Get-ActiveDoc
            $feat = $doc.FirstFeature()
            $smInfo = $null
            $flatSuppressed = $null
            while ($null -ne $feat) {
                $tn = $feat.GetTypeName2()
                if ($tn -eq 'SheetMetal') {
                    $def = $feat.GetDefinition()
                    $smInfo = [ordered]@{
                        feature = $feat.Name
                        thickness_mm = [math]::Round([double]$def.Thickness * 1000.0, 4)
                        bend_radius_mm = [math]::Round([double]$def.BendRadius * 1000.0, 4)
                        k_factor = [math]::Round([double]$def.KFactor, 4)
                    }
                } elseif ($tn -eq 'FlatPattern') {
                    $flatSuppressed = [bool]$feat.IsSuppressed()
                }
                $feat = $feat.GetNextFeature()
            }
            if ($null -eq $smInfo) { throw 'Current document is not a sheet metal part.' }
            $smInfo['is_flattened'] = ($flatSuppressed -eq $false)
            return $smInfo
        }

        'sw_sheetmetal_flatten' {
            $doc = Get-ActiveDoc
            $flatten = [bool](Get-Arg $ArgsObj 'flatten' $true)
            $feat = $doc.FirstFeature()
            while ($null -ne $feat) {
                if ($feat.GetTypeName2() -eq 'FlatPattern') {
                    $state = if ($flatten) { 1 } else { 0 }
                    $ok = $feat.SetSuppression2($state, 2, $null)
                    $null = $doc.EditRebuild3()
                    return [ordered]@{ ok = [bool]$ok; flattened = $flatten; feature = $feat.Name }
                }
                $feat = $feat.GetNextFeature()
            }
            throw 'No FlatPattern feature found in document.'
        }

        'sw_sheetmetal_convert' {
            $doc = Get-ActiveDoc
            $tM = [double](Get-Arg $ArgsObj 'thickness' 2) / 1000.0
            $rM = [double](Get-Arg $ArgsObj 'bend_radius' 2) / 1000.0
            $kf = [double](Get-Arg $ArgsObj 'k_factor' 0.44)
            $okConv = [bool]$doc.FeatureManager.InsertConvertToSheetMetal2($tM, $false, $false, $rM, 0.0, 1, 0.5, 1, 0.0, $false)
            if (-not $okConv) { throw 'InsertConvertToSheetMetal2 returned False. Select fixed face and bend edges first.' }
            $smFeatName = $null
            $smFeat = $doc.FirstFeature()
            while ($null -ne $smFeat) {
                if ($smFeat.GetTypeName2() -eq 'SheetMetal') {
                    $smFeatName = $smFeat.Name
                    $def = $smFeat.GetDefinition()
                    if ($null -ne $def) {
                        $acc = $false
                        try {
                            $acc = [bool]$def.AccessSelections($doc, $null)
                            $def.KFactor = $kf
                            $okMod = [bool]$smFeat.ModifyDefinition($def, $doc, $null)
                            if (-not $okMod -and $acc) { $def.ReleaseSelectionAccess() }
                        } catch {
                            if ($acc) { try { $def.ReleaseSelectionAccess() } catch {} }
                        }
                    }
                    break
                }
                $smFeat = $smFeat.GetNextFeature()
            }
            return [ordered]@{ converted = $true; feature = $smFeatName; thickness_mm = ($tM * 1000.0); k_factor = $kf }
        }

        'sw_sheetmetal_set_parameters' {
            $doc = Get-ActiveDoc
            $feat = $doc.FirstFeature()
            while ($null -ne $feat) {
                if ($feat.GetTypeName2() -eq 'SheetMetal') {
                    $def = $feat.GetDefinition()
                    $acc = [bool]$def.AccessSelections($doc, $null)
                    try {
                        $t = Get-Arg $ArgsObj 'thickness' $null
                        $r = Get-Arg $ArgsObj 'bend_radius' $null
                        $k = Get-Arg $ArgsObj 'k_factor' $null
                        if ($null -ne $t) { $def.Thickness = [double]$t / 1000.0 }
                        if ($null -ne $r) { $def.BendRadius = [double]$r / 1000.0 }
                        if ($null -ne $k) { $def.KFactor = [double]$k }
                        $ok = [bool]$feat.ModifyDefinition($def, $doc, $null)
                        if (-not $ok -and $acc) { $def.ReleaseSelectionAccess() }
                        return [ordered]@{ updated = $ok; feature = $feat.Name }
                    } catch {
                        if ($acc) { try { $def.ReleaseSelectionAccess() } catch {} }
                        throw
                    }
                }
                $feat = $feat.GetNextFeature()
            }
            throw 'No SheetMetal feature found.'
        }

        'sw_export_flat_pattern' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 1) { throw 'Flat pattern export requires a sheet metal part.' }
            $outPath = [string](Get-Arg $ArgsObj 'output_path' '')
            $modelPath = $doc.GetPathName()
            if ([string]::IsNullOrWhiteSpace($modelPath)) { throw 'Please save the part before exporting flat pattern DXF.' }
            $opts = 1
            if ([bool](Get-Arg $ArgsObj 'include_bend_lines' $true)) { $opts = $opts -bor 4 }
            if ([bool](Get-Arg $ArgsObj 'include_sketches' $false)) { $opts = $opts -bor 8 }
            $align = [double[]](0,0,0, 0,0,0, 0,0,0, 0,0,0)
            $ok = $doc.ExportToDWG2($outPath, $modelPath, 1, $true, $align, $false, $false, $opts, $null)
            return [ordered]@{ exported = [bool]$ok; output_path = $outPath }
        }

        'sw_assembly_components' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 2) { throw 'Active document is not an assembly.' }
            $topOnly = [bool](Get-Arg $ArgsObj 'top_level_only' $false)
            $comps = ConvertTo-SafeArray $doc.GetComponents($topOnly)
            $list = @()
            foreach ($c in $comps) {
                $list += [ordered]@{
                    name = $c.Name2
                    path = $c.GetPathName()
                    configuration = $c.ReferencedConfiguration
                    suppressed = [bool]$c.IsSuppressed()
                    fixed = [bool]$c.IsFixed()
                }
            }
            return [ordered]@{ count = $list.Count; components = $list }
        }

        'sw_assembly_insert' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 2) { throw 'Active document is not an assembly.' }
            $filePath = [string](Get-Arg $ArgsObj 'file_path' '')
            $xM = [double](Get-Arg $ArgsObj 'x' 0) / 1000.0
            $yM = [double](Get-Arg $ArgsObj 'y' 0) / 1000.0
            $zM = [double](Get-Arg $ArgsObj 'z' 0) / 1000.0
            $comp = $doc.AddComponent5($filePath, 0, '', $false, '', $xM, $yM, $zM)
            if ($null -eq $comp) { throw "AddComponent5 failed for $filePath" }
            return [ordered]@{ inserted = $true; component = $comp.Name2; path = $filePath }
        }

        'sw_component_transform' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 2) { throw 'Active document is not an assembly.' }
            $compName = [string](Get-Arg $ArgsObj 'component_name' '')
            $comp = $doc.GetComponentByName($compName)
            if ($null -eq $comp) { throw "Component not found: $compName" }
            $xform = $comp.Transform2
            $arr = @($xform.ArrayData)
            $dx = [double](Get-Arg $ArgsObj 'dx' 0) / 1000.0
            $dy = [double](Get-Arg $ArgsObj 'dy' 0) / 1000.0
            $dz = [double](Get-Arg $ArgsObj 'dz' 0) / 1000.0
            if ($dx -ne 0 -or $dy -ne 0 -or $dz -ne 0) {
                $arr[9]  = [double]$arr[9] + $dx
                $arr[10] = [double]$arr[10] + $dy
                $arr[11] = [double]$arr[11] + $dz
                $xform.ArrayData = $arr
                $comp.Transform2 = $xform
                $null = $doc.EditRebuild3()
            }
            return [ordered]@{
                component = $compName
                position_mm = @([math]::Round($arr[9]*1000, 4), [math]::Round($arr[10]*1000, 4), [math]::Round($arr[11]*1000, 4))
            }
        }

        'sw_mate_list' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 2) { throw 'Active document is not an assembly.' }
            $mates = @()
            $feat = $doc.FirstFeature()
            while ($null -ne $feat) {
                if ($feat.GetTypeName2() -eq 'MateGroup') {
                    $mf = $feat.GetFirstSubFeature()
                    while ($null -ne $mf) {
                        $mates += [ordered]@{
                            name = $mf.Name
                            type = $mf.GetTypeName2()
                            suppressed = [bool]$mf.IsSuppressed()
                        }
                        $mf = $mf.GetNextSubFeature()
                    }
                }
                $feat = $feat.GetNextFeature()
            }
            return [ordered]@{ count = $mates.Count; mates = $mates }
        }

        'sw_mate_add' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 2) { throw 'Active document is not an assembly.' }
            $mt = [string](Get-Arg $ArgsObj 'mate_type' 'coincident')
            $distM = [double](Get-Arg $ArgsObj 'distance' 0) / 1000.0
            $angRad = [double](Get-Arg $ArgsObj 'angle_deg' 0) * ([math]::PI / 180.0)
            $flip = [bool](Get-Arg $ArgsObj 'flip' $false)
            $typeCode = switch ($mt) {
                'coincident' { 0 }
                'concentric' { 1 }
                'perpendicular' { 2 }
                'parallel' { 3 }
                'distance' { 5 }
                'angle' { 6 }
                default { 0 }
            }
            [int]$errStatus = 0
            $mate = $doc.AddMate5($typeCode, 2, $flip, $distM, $distM, $distM, 0, 0, $angRad, $angRad, $angRad, $false, $false, 0, [ref]$errStatus)
            $null = $doc.EditRebuild3()
            return [ordered]@{ created = ($null -ne $mate); mate_type = $mt; error_status = $errStatus }
        }

        'sw_assembly_interference' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 2) { throw 'Active document is not an assembly.' }
            $mgr = $doc.InterferenceDetectionManager
            try {
                $mgr.TreatCoincidenceAsInterference = [bool](Get-Arg $ArgsObj 'treat_coincidence_as_interference' $false)
                $mgr.TreatSubAssembliesAsComponents = $false
                $items = ConvertTo-SafeArray $mgr.GetInterferences()
                $results = @()
                foreach ($it in $items) {
                    $comps = (ConvertTo-SafeArray $it.Components) | ForEach-Object { $_.Name2 }
                    $results += [ordered]@{
                        volume_mm3 = [math]::Round([double]$it.Volume * 1e9, 4)
                        components = @($comps)
                    }
                }
                return [ordered]@{ interference_count = $results.Count; interferences = $results }
            } finally {
                try { $mgr.Done() } catch {}
            }
        }

        'sw_drawing_read' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 3) { throw 'Active document is not a drawing.' }
            $sheetNames = @($doc.GetSheetNames())
            $curSheet = $doc.GetCurrentSheet()
            $views = @()
            $v = $doc.GetFirstView()
            while ($null -ne $v) {
                $views += [ordered]@{
                    name = $v.Name
                    type = $v.Type
                    scale = @($v.ScaleRatio)
                    referenced_model = $v.GetReferencedModelName()
                }
                $v = $v.GetNextView()
            }
            return [ordered]@{
                active_sheet = $curSheet.GetName()
                sheets = $sheetNames
                view_count = $views.Count
                views = $views
            }
        }

        'sw_drawing_properties' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 3) { throw 'Active document is not a drawing.' }
            $sh = $doc.GetCurrentSheet()
            $props = @($sh.GetProperties2())
            return [ordered]@{
                sheet_name = $sh.GetName()
                paper_size = $props[0]
                template_in = $props[1]
                scale_numerator = $props[2]
                scale_denominator = $props[3]
                first_angle = [bool]$props[4]
                width_mm = [math]::Round([double]$props[5] * 1000.0, 2)
                height_mm = [math]::Round([double]$props[6] * 1000.0, 2)
            }
        }

        'sw_sheet_list' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 3) { throw 'Active document is not a drawing.' }
            return [ordered]@{
                active = $doc.GetCurrentSheet().GetName()
                sheets = @($doc.GetSheetNames())
            }
        }

        'sw_view_list' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 3) { throw 'Active document is not a drawing.' }
            $views = @()
            $v = $doc.GetFirstView()
            while ($null -ne $v) {
                $pos = @($v.Position)
                $views += [ordered]@{
                    name = $v.Name
                    scale = @($v.ScaleRatio)
                    position_mm = if ($pos.Count -ge 2) { @([math]::Round($pos[0]*1000, 2), [math]::Round($pos[1]*1000, 2)) } else { @() }
                    referenced_model = $v.GetReferencedModelName()
                }
                $v = $v.GetNextView()
            }
            return [ordered]@{ count = $views.Count; views = $views }
        }

        'sw_table_bom' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 3) { throw 'Active document is not a drawing.' }
            $tables = @()
            $feat = $doc.FirstFeature()
            while ($null -ne $feat) {
                if ($feat.GetTypeName2() -eq 'BomFeat') {
                    $bom = $feat.GetSpecificFeature2()
                    $annos = ConvertTo-SafeArray $bom.GetTableAnnotations()
                    foreach ($ta in $annos) {
                        $rows = @()
                        for ($r = 0; $r -lt $ta.RowCount; $r++) {
                            $row = @()
                            for ($c = 0; $c -lt $ta.ColumnCount; $c++) {
                                $row += $ta.Text($r, $c)
                            }
                            $rows += ,$row
                        }
                        $tables += [ordered]@{ feature = $feat.Name; rows = $rows }
                    }
                }
                $feat = $feat.GetNextFeature()
            }
            return [ordered]@{ count = $tables.Count; tables = $tables }
        }

        'sw_export_part' {
            $doc = Get-ActiveDoc
            $outPath = ([string](Get-Arg $ArgsObj 'output_path' '')).Trim()
            if ([string]::IsNullOrWhiteSpace($outPath)) { throw 'output_path is required for sw_export_part' }
            [int]$errs = 0
            [int]$warns = 0
            $doc.ClearSelection2($true)
            $ok = $doc.Extension.SaveAs3($outPath, 0, 3, $null, $null, [ref]$errs, [ref]$warns)
            return [ordered]@{ exported = [bool]$ok; output_path = $outPath; errors = $errs; warnings = $warns }
        }

        'sw_export_drawing' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 3) { throw 'Active document is not a drawing.' }
            $outPath = ([string](Get-Arg $ArgsObj 'output_path' '')).Trim()
            if ([string]::IsNullOrWhiteSpace($outPath)) { throw 'output_path is required for sw_export_drawing' }
            [int]$errs = 0
            [int]$warns = 0
            $doc.ClearSelection2($true)
            $ok = $doc.Extension.SaveAs3($outPath, 0, 3, $null, $null, [ref]$errs, [ref]$warns)
            return [ordered]@{ exported = [bool]$ok; output_path = $outPath; errors = $errs; warnings = $warns }
        }

        'sw_body_color' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 1) { throw 'sw_body_color applies to part documents' }
            $rawBodies = ConvertTo-SafeArray $doc.GetBodies2(0, $true)
            $bodyInfos = @()
            foreach ($b in $rawBodies) {
                $curMp = $null
                try {
                    $mp = $b.MaterialPropertyValues2
                    if ($null -ne $mp) { $curMp = @($mp | ForEach-Object { [math]::Round([double]$_, 4) }) }
                } catch {}
                $bodyInfos += [ordered]@{ body = $b; name = [string]$b.Name; material_values = $curMp }
            }
            $items = Get-Arg $ArgsObj 'items' $null
            if ($null -eq $items) {
                $hasRgb = ($null -ne (Get-Arg $ArgsObj 'rgb' $null))
                $hasClear = [bool](Get-Arg $ArgsObj 'clear' $false)
                if ($hasRgb -or $hasClear) {
                    $items = @($ArgsObj)
                } else {
                    return [ordered]@{
                        count = $bodyInfos.Count
                        bodies = @($bodyInfos | ForEach-Object { [ordered]@{ name = $_.name; material_values = $_.material_values } })
                    }
                }
            }
            $updated = @()
            $unmatched = @()
            foreach ($spec in $items) {
                $target = [string](Get-Arg $spec 'body_name' '')
                $usePrefix = [bool](Get-Arg $spec 'match_prefix' $false)
                if ($target.EndsWith('*')) {
                    $target = $target.Substring(0, $target.Length - 1)
                    $usePrefix = $true
                }
                $matched = @()
                foreach ($bi in $bodyInfos) {
                    if ([string]::IsNullOrEmpty($target) -or ($usePrefix -and $bi.name.StartsWith($target)) -or ($bi.name -eq $target)) {
                        $matched += $bi
                    }
                }
                if ($matched.Count -eq 0) {
                    $unmatched += $target
                    continue
                }
                if ([bool](Get-Arg $spec 'clear' $false)) {
                    foreach ($bi in $matched) {
                        $clrOk = [bool]$bi.body.RemoveMaterialProperty(1, $null)
                        $updated += [ordered]@{ body_name = $bi.name; cleared = $clrOk }
                    }
                } else {
                    $rgbVal = ConvertTo-SafeArray (Get-Arg $spec 'rgb' $null)
                    if ($rgbVal.Count -ne 3) { throw 'rgb must be a 3-element array [r, g, b]' }
                    $vals = @([double]$rgbVal[0], [double]$rgbVal[1], [double]$rgbVal[2])
                    if (($vals | Measure-Object -Maximum).Maximum -gt 1.0) {
                        $vals = @($vals[0] / 255.0, $vals[1] / 255.0, $vals[2] / 255.0)
                    }
                    $matArr = [double[]]@(
                        [math]::Max(0.0, [math]::Min(1.0, $vals[0])),
                        [math]::Max(0.0, [math]::Min(1.0, $vals[1])),
                        [math]::Max(0.0, [math]::Min(1.0, $vals[2])),
                        [double](Get-Arg $spec 'ambient' 0.5),
                        [double](Get-Arg $spec 'diffuse' 0.85),
                        [double](Get-Arg $spec 'specular' 0.45),
                        [double](Get-Arg $spec 'shininess' 0.4),
                        [double](Get-Arg $spec 'transparency' 0.0),
                        [double](Get-Arg $spec 'emission' 0.0)
                    )
                    foreach ($bi in $matched) {
                        $bi.body.MaterialPropertyValues2 = $matArr
                        $updated += [ordered]@{ body_name = $bi.name; rgb = @([math]::Round($matArr[0],4), [math]::Round($matArr[1],4), [math]::Round($matArr[2],4)) }
                    }
                }
            }
            try { $doc.GraphicsRedraw2() } catch {}
            return [ordered]@{ total_bodies = $bodyInfos.Count; updated_count = $updated.Count; updated = $updated; unmatched = $unmatched }
        }

        'sw_component_faces' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 2) { throw 'Active document is not an assembly.' }
            $cname = [string](Get-Arg $ArgsObj 'component_name' '')
            $comp = $doc.GetComponentByName($cname)
            if ($null -eq $comp) { throw "Component not found: $cname" }
            $xf = $comp.Transform2
            if ($null -eq $xf) { throw "Component '$cname' has no Transform2 (may be suppressed)" }
            $arr = @($xf.ArrayData | ForEach-Object { [double]$_ })
            $ftype = ([string](Get-Arg $ArgsObj 'face_type' 'all')).Trim().ToLowerInvariant()
            if ($ftype -notin @('all', 'cylinder', 'plane')) { throw "Invalid face_type: $ftype" }
            $minArea = [double](Get-Arg $ArgsObj 'min_area_mm2' 0.5)
            $maxFaces = [int](Get-Arg $ArgsObj 'max_faces' 60)
            $cyls = @()
            $planes = @()
            foreach ($body in (ConvertTo-SafeArray $comp.GetBodies2(0))) {
                foreach ($face in (ConvertTo-SafeArray $body.GetFaces())) {
                    $areaMm2 = [double]$face.GetArea() * 1e6
                    if ($areaMm2 -lt $minArea) { continue }
                    $surf = $face.GetSurface()
                    $isCyl = [bool]$surf.IsCylinder()
                    $isPln = [bool]$surf.IsPlane()
                    if (-not $isCyl -and -not $isPln) { continue }
                    if ($isCyl -and ($ftype -notin @('all', 'cylinder'))) { continue }
                    if ($isPln -and ($ftype -notin @('all', 'plane'))) { continue }
                    if ($isCyl) {
                        $cp = @($surf.CylinderParams | ForEach-Object { [double]$_ })
                        $rMm = [math]::Round($cp[6] * 1000.0, 4)
                        $cyls += [ordered]@{ type = 'cylinder'; diameter_mm = [math]::Round($rMm * 2.0, 4); radius_mm = $rMm; area_mm2 = [math]::Round($areaMm2, 2) }
                    } elseif ($isPln) {
                        $planes += [ordered]@{ type = 'plane'; area_mm2 = [math]::Round($areaMm2, 2) }
                    }
                }
            }
            return [ordered]@{
                component = $cname
                cylinder_count = $cyls.Count
                plane_count = $planes.Count
                cylinders = @($cyls | Select-Object -First $maxFaces)
                planes = @($planes | Select-Object -First $maxFaces)
            }
        }

        'sw_mate_drive' {
            $doc = Get-ActiveDoc
            if ($doc.GetType() -ne 2) { throw 'Active document is not an assembly.' }
            $mname = [string](Get-Arg $ArgsObj 'mate_name' '')
            $targetVal = [double](Get-Arg $ArgsObj 'value' 0.0)
            $rebuild = [bool](Get-Arg $ArgsObj 'rebuild' $true)
            $mateFeat = $null
            $feat = $doc.FirstFeature()
            while ($null -ne $feat) {
                if ($feat.GetTypeName2() -eq 'MateGroup') {
                    $mf = $feat.GetFirstSubFeature()
                    while ($null -ne $mf) {
                        if ($mf.Name -eq $mname) { $mateFeat = $mf; break }
                        $mf = $mf.GetNextSubFeature()
                    }
                    if ($null -ne $mateFeat) { break }
                }
                $feat = $feat.GetNextFeature()
            }
            if ($null -eq $mateFeat) { throw "Mate not found: $mname" }
            $mtype = [string]$mateFeat.GetTypeName2()
            $isAngleArg = Get-Arg $ArgsObj 'is_angle' $null
            $isAngle = if ($null -ne $isAngleArg) { [bool]$isAngleArg } else { $mtype -like '*Angle*' }
            $valSi = if ($isAngle) { $targetVal * ([math]::PI / 180.0) } else { $targetVal / 1000.0 }
            $dd = $mateFeat.GetFirstDisplayDimension()
            if ($null -eq $dd) { throw "Mate '$mname' has no display dimension to drive" }
            $dim = $dd.GetDimension2(0)
            $rc = [int]$dim.SetSystemValue3($valSi, 1, $null)
            if ($rc -ne 0) {
                $dim.SystemValue = $valSi
            }
            if ($rebuild) { $null = $doc.ForceRebuild3($false) }
            $rawV = [double]$dim.SystemValue
            $readback = [math]::Round((if ($isAngle) { $rawV * 180.0 / [math]::PI } else { $rawV * 1000.0 }), 4)
            return [ordered]@{
                mate_name = $mname
                mate_type = $mtype
                method = if ($rc -eq 0) { 'SetSystemValue3' } else { 'SystemValue' }
                requested_value = $targetVal
                readback_value = $readback
                unit = if ($isAngle) { 'deg' } else { 'mm' }
                verify_component = $null
            }
        }

        'sw_select_by_id' {
            $doc = Get-ActiveDoc
            $name = [string](Get-Arg $ArgsObj 'name' '')
            $type = [string](Get-Arg $ArgsObj 'type' '')
            $xM = [double](Get-Arg $ArgsObj 'x' 0) / 1000.0
            $yM = [double](Get-Arg $ArgsObj 'y' 0) / 1000.0
            $zM = [double](Get-Arg $ArgsObj 'z' 0) / 1000.0
            $append = [bool](Get-Arg $ArgsObj 'append' $false)
            $mark = [int](Get-Arg $ArgsObj 'mark' 0)
            $ok = $doc.Extension.SelectByID2($name, $type, $xM, $yM, $zM, $append, $mark, $null, 0)
            return [ordered]@{ selected = [bool]$ok; name = $name; type = $type }
        }

        'sw_api_call' {
            $member = ([string](Get-Arg $ArgsObj 'member' '')).Trim()
            if ($member -notmatch '^[A-Za-z][A-Za-z0-9_]*$') {
                throw "Invalid COM member identifier: $member"
            }
            if ($member -match '^I?(ExitApp|Quit|QuitDoc|CloseDoc|CloseAllDocuments|CloseAndReopen\d*|ForceReleaseLocks|RunMacro\d*|RunAttachedMacro|RunJournal(?:Cmd)?|RunCommand|RunBatchSaveProcess|InsertMacroFeature\d*|LoadAddIn|UnloadAddIn|SetAddinCallbackInfo\d*|Reload.*|Replace.*|SendMsgToUser\d*|GetOpenFileName\d*|ShowBatchSaveTo3DExperienceDlg|PrintDirect|PrintOut\d*|CopyDocument|MoveDocument|OpenDoc(?:\d*|Silent)|LoadFile\d*|Save\d*|SaveSilent|SaveAs(?:\d*|Silent)|SavePackAndGo|SaveDeFeaturedFile|CreatePrunedModelArchive|SaveSettings|LoadAdminSettingsFile|DocumentVisible|EditDelete|DeleteSelection\d*|DeleteConfiguration\d*|DeleteAllRelations|DeleteDesignTable|DeleteCustomInfo\d*|SetCurrentWorkingDirectory|CommandInProgress|SetUserPreference.*|DisplayControl)$') {
                throw "Blocked dangerous or blocking COM member: $member"
            }
            $targetName = [string](Get-Arg $ArgsObj 'target' 'doc')
            $isProp = [bool](Get-Arg $ArgsObj 'is_property' $false)
            $rebuild = [bool](Get-Arg $ArgsObj 'rebuild' $false)
            $callArgs = @(Get-Arg $ArgsObj 'args' @())

            $app = Get-SwApp
            $targetObj = switch ($targetName) {
                'app' { $app }
                'doc' { Get-ActiveDoc }
                'feature_mgr' { (Get-ActiveDoc).FeatureManager }
                'sketch_mgr' { (Get-ActiveDoc).SketchManager }
                'extension' { (Get-ActiveDoc).Extension }
                'equation_mgr' { (Get-ActiveDoc).GetEquationMgr() }
                default { throw "Unknown target: $targetName" }
            }

            $res = if ($isProp) {
                $targetObj.$member
            } else {
                $targetObj.GetType().InvokeMember($member, [System.Reflection.BindingFlags]::InvokeMethod, $null, $targetObj, [object[]]$callArgs)
            }
            if ($rebuild -and $null -ne $app.ActiveDoc) {
                $null = $app.ActiveDoc.EditRebuild3()
            }
            return [ordered]@{
                target = $targetName
                member = $member
                result = if ($null -eq $res) { $null } else { "$res" }
            }
        }

        default {
            throw "Unknown SolidWorks MCP tool: $Tool"
        }
    }
}

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if ($trimmed.Length -eq 0) { continue }

    $reqId = $null
    try {
        $req = $trimmed | ConvertFrom-Json
        $reqId = $req.id
        $data = Dispatch-Tool -Tool ([string]$req.tool) -ArgsObj $req.args
        $resp = [ordered]@{ id = $reqId; ok = $true; data = $data }
    } catch {
        $resp = [ordered]@{ id = $reqId; ok = $false; error = $_.Exception.Message }
    }

    $json = ConvertTo-Json -InputObject $resp -Depth 10 -Compress
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}
