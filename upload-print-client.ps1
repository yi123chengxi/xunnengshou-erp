# 打印客户端安装包投递脚本（一次性，需服务器 root 口令；口令只在内存中以 SecureString 存在，不写盘、不进历史）
# 用法：  powershell -NoProfile -ExecutionPolicy Bypass -File .\upload-print-client.ps1
param(
    [string]$ServerHost = '120.27.143.175',
    [string]$User = 'root',
    [string]$RemoteDir = '/var/www/factory-management/server/downloads',
    [string]$LocalDir = "$PSScriptRoot\print-client\release",
    [string[]]$Files = @(
        'xunnengshou-print-client-setup.exe',
        'xunnengshou-print-client-setup.exe.blockmap',
        'latest.yml'
    )
)

$ErrorActionPreference = 'Stop'
if (-not (Get-Module -ListAvailable Posh-SSH)) { throw '未安装 Posh-SSH 模块，请先执行: Install-Module Posh-SSH -Scope CurrentUser' }

foreach ($f in $Files) {
    $p = Join-Path $LocalDir $f
    if (-not (Test-Path $p)) { throw "本地缺少产物: $p" }
}

# 弹窗输入口令：SecureString 只在内存中，不写盘、不进 PSReadLine 历史
$cred = Get-Credential -UserName $User -Message "请输入 $ServerHost 的 $User 口令"

$session = New-SFTPSession -ComputerName $ServerHost -Credential $cred -AcceptKey
try {
    Write-Output "已连接 $ServerHost，目标目录 $RemoteDir"
    foreach ($f in $Files) {
        # Set-SFTPItem 的 -Path 不做通配符展开，必须逐个文件显式列出
        Set-SFTPItem -SessionId $session.SessionId -Path (Join-Path $LocalDir $f) -Destination $RemoteDir -Force -Timeout 3600
        Write-Output "已上传 $f"
    }
} finally {
    Remove-SFTPSession -SessionId $session.SessionId | Out-Null
}

# 远端字节级对账
$ssh = New-SSHSession -ComputerName $ServerHost -Credential $cred -AcceptKey
try {
    $sum = Invoke-SSHCommand -SessionId $ssh.SessionId -Command "cd $RemoteDir && sha512sum xunnengshou-print-client-setup.exe && ls -l xunnengshou-print-client-setup.exe latest.yml && head -3 latest.yml"
    Write-Output '--- 远端 ---'
    $sum.Output | ForEach-Object { Write-Output $_ }
} finally {
    Remove-SSHSession -SessionId $ssh.SessionId | Out-Null
}

Write-Output '--- 本地 ---'
$exe = Join-Path $LocalDir 'xunnengshou-print-client-setup.exe'
$localHash = (Get-FileHash -Algorithm SHA512 -Path $exe).Hash.ToLower()
Write-Output ("sha512 " + $localHash)
Write-Output ("size   " + (Get-Item $exe).Length)
Write-Output '公网核验: curl https://www.xns114.com/downloads/latest.yml 应显示 version: 1.1.6'
