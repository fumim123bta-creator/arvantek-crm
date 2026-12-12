' Roda o ligar-ia-local.bat sem abrir janela preta.
Set sh = CreateObject("WScript.Shell")
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
sh.Run """" & dir & "\ligar-ia-local.bat""", 0, False
