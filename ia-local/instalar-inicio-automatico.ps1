# Coloca um atalho na pasta Inicializar do Windows para ligar a IA local ao entrar no Windows.
# Para desfazer: apague "Arvantek IA local.lnk" da pasta Inicializar (Win+R, shell:startup).
$vbs = Join-Path $PSScriptRoot 'ligar-ia-local-escondido.vbs'
$startup = [Environment]::GetFolderPath('Startup')
$lnk = Join-Path $startup 'Arvantek IA local.lnk'
$sh = New-Object -ComObject WScript.Shell
$s = $sh.CreateShortcut($lnk)
$s.TargetPath = "$env:WINDIR\System32\wscript.exe"
$s.Arguments = '"' + $vbs + '"'
$s.WorkingDirectory = $PSScriptRoot
$s.Description = 'Liga o LM Studio (IA local do Arvantek CRM)'
$s.Save()
if (Test-Path $lnk) { Write-Host "OK: atalho criado em $lnk" } else { Write-Host 'FALHOU' }
