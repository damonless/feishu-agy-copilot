Option Explicit

Dim fso, wshShell, scriptDir, projectRoot, nodeExe, watchdogScript
Dim pathEnv, pathDirs, dirItem, candidate, fallbackCandidates, fb

Set fso = CreateObject("Scripting.FileSystemObject")
Set wshShell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectRoot = fso.GetParentFolderName(scriptDir)
watchdogScript = projectRoot & "\scripts\feishu-watchdog.mjs"

nodeExe = ""

' Search PATH without spawning a visible console window
pathEnv = wshShell.ExpandEnvironmentStrings("%PATH%")
If Len(pathEnv) > 0 Then
    pathDirs = Split(pathEnv, ";")
    For Each dirItem In pathDirs
        dirItem = Trim(dirItem)
        If Len(dirItem) > 0 Then
            If Left(dirItem, 1) = """" And Right(dirItem, 1) = """" And Len(dirItem) >= 2 Then
                dirItem = Mid(dirItem, 2, Len(dirItem) - 2)
            End If
            If Len(dirItem) > 0 Then
                If Right(dirItem, 1) <> "\" Then
                    dirItem = dirItem & "\"
                End If
                candidate = dirItem & "node.exe"
                If fso.FileExists(candidate) Then
                    nodeExe = candidate
                    Exit For
                End If
            End If
        End If
    Next
End If

' Fallback to standard Node.js installation locations
If nodeExe = "" Then
    fallbackCandidates = Array( _
        "C:\Users\Administrator\AppData\Local\NodeJS\node-v22.23.3-win-x64\node.exe", _
        "C:\Program Files\nodejs\node.exe" _
    )
    For Each fb In fallbackCandidates
        If fso.FileExists(fb) Then
            nodeExe = fb
            Exit For
        End If
    Next
End If

If nodeExe = "" Or Not fso.FileExists(watchdogScript) Then
    WScript.Quit 1
End If

wshShell.CurrentDirectory = projectRoot
wshShell.Run """" & nodeExe & """ """ & watchdogScript & """", 0, False
