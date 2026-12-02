' Starts ReviveTV without opening any window (used by the shortcut and by automatic startup).
Dim dir: dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "\Start-ReviveTV.ps1""", 0, False
