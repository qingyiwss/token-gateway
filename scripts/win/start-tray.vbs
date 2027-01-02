' Token Gateway tray launcher (046 R3).
' Starts tray.ps1 fully hidden (no console window) and forwards any arguments.
' Usage: wscript.exe //nologo start-tray.vbs [-DataDir <path>] [-Port <port>] ...
Option Explicit

Dim fso, shell, scriptDir, trayPath, argList, i, command
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
trayPath = fso.BuildPath(scriptDir, "tray.ps1")

argList = ""
For i = 0 To WScript.Arguments.Count - 1
  argList = argList & " """ & Replace(WScript.Arguments(i), """", """""") & """"
Next

command = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & trayPath & """" & argList
WScript.Quit shell.Run(command, 0, False)
