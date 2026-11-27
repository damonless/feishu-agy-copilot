Option Explicit

Dim fso, wshShell, scriptDir, projectRoot, nodeExe, watchdogScript, logDir, errLogPath
Dim pathEnv, pathDirs, dirItem, candidate, fallbackCandidates, fb

Sub WriteLauncherError(msg)
    On Error Resume Next
    If Not fso.FolderExists(logDir) Then
        fso.CreateFolder(logDir)
    End If
    Dim ts, f
    ts = Now()
    Set f = fso.OpenTextFile(errLogPath, 8, True)
    If Not f Is Nothing Then
        f.WriteLine "[" & ts & "] [launcher] " & msg
        f.Close
    End If
    On Error GoTo 0
End Sub

Set fso = CreateObject("Scripting.FileSystemObject")
Set wshShell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectRoot = fso.GetParentFolderName(scriptDir)
watchdogScript = projectRoot & "\scripts\feishu-watchdog.mjs"
logDir = projectRoot & "\logs"
errLogPath = logDir & "\launcher-error.log"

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

' Fallback to standard dynamic Node.js installation locations (no hardcoded usernames)
If nodeExe = "" Then
    fallbackCandidates = Array( _
        wshShell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe"), _
        wshShell.ExpandEnvironmentStrings("%ProgramFiles(x86)%\nodejs\node.exe"), _
        wshShell.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe") _
    )
    For Each fb In fallbackCandidates
        If fso.FileExists(fb) Then
            nodeExe = fb
            Exit For
        End If
    Next
End If

If nodeExe = "" Then
    WriteLauncherError "node.exe not found in PATH or standard installation directories."
    WScript.Quit 1
End If

If Not fso.FileExists(watchdogScript) Then
    WriteLauncherError "Watchdog script missing: " & watchdogScript
    WScript.Quit 1
End If

On Error Resume Next
wshShell.CurrentDirectory = projectRoot
wshShell.Run """" & nodeExe & """ """ & watchdogScript & """", 0, False
If Err.Number <> 0 Then
    WriteLauncherError "Failed to launch watchdog (" & nodeExe & "): " & Err.Description & " (code " & Err.Number & ")"
    WScript.Quit 1
End If
On Error GoTo 0
