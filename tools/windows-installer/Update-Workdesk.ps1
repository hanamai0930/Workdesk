# Local interactive updater for the per-user Windows installation.
param([string]$Package, [string]$ExpectedSha256, [switch]$Apply)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName Microsoft.VisualBasic
$appDirectory = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $appDirectory 'Workdesk.exe'
$releasePython = Join-Path $appDirectory 'runtime\python\python.exe'
$releaseControl = Join-Path $PSScriptRoot 'release_instance.py'
$oldRelease = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $appDirectory 'release.json') | ConvertFrom-Json

function Confirm-FileDigest([string]$path, [string]$expected) {
    if ($expected -notmatch '^[0-9A-Fa-f]{64}$') { throw '需要发行说明中的完整 SHA-256。' }
    $guard = [IO.File]::Open($path, 'Open', 'Read', 'Read')
    try {
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $actual = [BitConverter]::ToString($sha.ComputeHash($guard)).Replace('-', '') } finally { $sha.Dispose() }
        if ($actual -ne $expected) { throw '安装包与发行摘要不符。' }
        return $guard
    } catch { $guard.Dispose(); throw }
}

function Run-Setup([string]$installer) {
    $result = Start-Process -FilePath $installer -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/CURRENTUSER','/TASKS=',('/DIR="' + $appDirectory + '"')) -PassThru -Wait
    if ($result.ExitCode -ne 0) { throw ('安装程序返回 ' + $result.ExitCode) }
}

function Read-RunningInstance {
    $raw = & $releasePython -I -B -X utf8 $releaseControl status
    if ($LASTEXITCODE -ne 0) { throw '无法核对安装实例。' }
    $state = $raw | ConvertFrom-Json
    if ($state.channel -ne 'release' -or $state.program_root -ne $appDirectory -or $state.backend_state -ne 'RUNNING' -or $state.ui_state -ne 'RUNNING') {
        throw '请先打开本安装版，核对运行状态。'
    }
    return $state
}

try {
    $before = Read-RunningInstance
    $oldManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $appDirectory 'runtime/workdesk-core/manifest.json') | ConvertFrom-Json
    $oldHash = (Get-Content -Raw -LiteralPath (Join-Path $appDirectory 'installer.sha256')).Trim()
    if ($oldRelease.version -notmatch '^[a-zA-Z0-9.-]+$' -or $oldHash -notmatch '^[a-fA-F0-9]{64}$') { throw '现有版本的恢复依据无效。' }
    $cached = Join-Path $env:LOCALAPPDATA ('Workdesk-v1.2\installer-cache\' + $oldRelease.version + '\' + $oldHash + '.exe')
    $priorGuard = Confirm-FileDigest $cached $oldHash
    if ($Apply) {
        $selected = (Get-Item -LiteralPath $Package).FullName
    } else {
        $picker = New-Object Windows.Forms.OpenFileDialog
        $picker.Filter = 'Workdesk 安装包|Workdesk-Setup-*-x64.exe'
        $picker.Title = '选择从 Workdesk 发行渠道取得的更新包'
        if ($picker.ShowDialog() -ne 'OK') { return }
        $selected = $picker.FileName
    }
    if ([IO.Path]::GetFileName($selected) -notmatch '^Workdesk-Setup-([0-9][0-9A-Za-z.-]*)-x64\.exe$') { throw '请选择带版本号的 Workdesk x64 安装包。' }
    $targetVersion = $Matches[1]
    $digest = if ($Apply) { $ExpectedSha256 } else { [Microsoft.VisualBasic.Interaction]::InputBox('请从该版本的发行说明复制 SHA-256，以核对更新包来源和内容。', ('更新至 Workdesk ' + $targetVersion)).Trim() }
    if (!$digest) { return }
    $newGuard = Confirm-FileDigest $selected $digest
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($selected)
    $priorInfo = [Diagnostics.FileVersionInfo]::GetVersionInfo($cached)
    if ($info.ProductName.Trim() -ne 'Workdesk' -or ([version]($info.FileVersion.Trim())) -lt ([version]($priorInfo.FileVersion.Trim()))) { throw '请选择当前或较新的 Workdesk 安装包。' }
    if (([version]($info.FileVersion.Trim())) -eq ([version]($priorInfo.FileVersion.Trim())) -and $digest -ne $oldHash) { throw '相同版本的内容与原发行摘要不同，请核对版本。' }
    if (!$Apply -and [Windows.Forms.MessageBox]::Show(('备份当前资料并从 ' + $oldRelease.version + ' 更新至 ' + $targetVersion + '？'), 'Workdesk 更新', 'YesNo') -ne 'Yes') { return }
    $prepared = & $releasePython -I -B -X utf8 $releaseControl prepare-update
    if ($LASTEXITCODE -ne 0 -or !(($prepared | ConvertFrom-Json).backup_id)) { throw '未能完成备份或安全停止。请回到原任务处理在途工作与回执。' }
    & $launcher --check-stopped | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '关闭原窗口后，请从现有版本重试。' }
    $audit = Join-Path $before.user_root ('runtime/update-' + [guid]::NewGuid().ToString() + '.json')
    $entry = [ordered]@{instance_id=$before.instance_id; previous=$oldRelease.version; target=$targetVersion; sha256=$digest; previous_sha256=$oldHash; backup_id=($prepared | ConvertFrom-Json).backup_id; state='PREPARED'}
    $entry | ConvertTo-Json | Set-Content -LiteralPath $audit -Encoding UTF8
    try {
        Run-Setup $selected
        $actual = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $appDirectory 'release.json') | ConvertFrom-Json
        if ($actual.version -ne $targetVersion) { throw '安装后的版本与选择不符。' }
        $newManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $appDirectory 'runtime/workdesk-core/manifest.json') | ConvertFrom-Json
        if ($newManifest.storage_schema -ne $oldManifest.storage_schema) { throw '资料格式变化，请按本版迁移说明单独升级。' }
        & $launcher --background | Out-Null
        if ($LASTEXITCODE -ne 0) { throw '更新后启动失败。' }
        $after = Read-RunningInstance
        if ($after.instance_id -ne $before.instance_id -or $after.data_root -ne $before.data_root) { throw '更新后实例或资料库与原记录不符。' }
    } catch {
        $reason = $_.Exception.Message
        & $launcher --stop | Out-Null
        & $launcher --check-stopped | Out-Null
        if ($LASTEXITCODE -ne 0) { throw ('状态待核对。保留了原版安装包 ' + $cached + '。' + $reason) }
        Run-Setup $cached
        & $launcher --background | Out-Null
        $restored = Read-RunningInstance
        if ($restored.instance_id -ne $before.instance_id -or $restored.data_root -ne $before.data_root) { throw '原版恢复后实例或资料身份待核对。' }
        $entry.state = 'ROLLED_BACK'
        $entry | ConvertTo-Json | Set-Content -LiteralPath $audit -Encoding UTF8
        throw ('更新失败，已重新启动原版。' + $reason)
    }
    $entry.state = 'RUNNING'
    $entry | ConvertTo-Json | Set-Content -LiteralPath $audit -Encoding UTF8
    if (!$Apply) { & $launcher }
} catch {
    if ($Apply) { throw }
    [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Workdesk 更新')
} finally {
    if ($newGuard) { $newGuard.Dispose() }
    if ($priorGuard) { $priorGuard.Dispose() }
}
