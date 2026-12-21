' Keeps the towel rail controller running: restarts it 10 seconds after it stops.
' Started at log-on by "Towel rail controller.vbs" in the Startup folder.
'
' The loop lives here, under wscript, rather than in a batch file: wscript has no console,
' so a stray Ctrl+C can only stop the controller itself, which this loop then restarts.
' (A batch file would stop at a hidden "Terminate batch job (Y/N)?" prompt and never restart.)

Option Explicit

Dim shell, fso, folder, logPath, exitCode
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
logPath = folder & "\server.log"
shell.CurrentDirectory = folder

Sub WriteLog(text)
  ' A failed log write (e.g. the log is locked) must never stop the loop.
  On Error Resume Next
  Dim f
  Set f = fso.OpenTextFile(logPath, 8, True) ' 8 = append, create if missing
  f.WriteLine Now & " " & text
  f.Close
End Sub

' If the controller is already listening on port 8080, another copy is running: leave it be.
If shell.Run("cmd /c netstat -ano -p tcp | findstr /r /c:"":8080 .*LISTENING""", 0, True) = 0 Then WScript.Quit

Do
  WriteLog "starting controller"
  ' Window style 0 = hidden; True = wait for it to exit and return its exit code.
  exitCode = shell.Run("cmd /c """"C:\Program Files\nodejs\node.exe"" server.mjs >> server.log 2>&1""", 0, True)
  ' Exit code 3 means another copy is already running: leave that one be.
  If exitCode = 3 Then WScript.Quit
  WriteLog "controller stopped (exit code " & exitCode & "), restarting in 10 seconds"
  WScript.Sleep 10000
Loop
