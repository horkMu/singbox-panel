' sing-box panel - hidden launcher (used by scheduled task / autostart)
' wscript //B start-panel-hidden.vbs
Option Explicit
Dim sh, fso, root, nodeExe, cmd, nf, ts
Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

root = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = root

nodeExe = "node.exe"
nf = root & "\data\node-path.txt"
If fso.FileExists(nf) Then
    Set ts = fso.OpenTextFile(nf, 1)
    If Not ts.AtEndOfStream Then nodeExe = Trim(ts.ReadLine())
    ts.Close
End If
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"

' kill existing panel listening on port 9091 if any
sh.Run "cmd /c for /f ""tokens=5"" %a in ('netstat -aon ^| findstr :9091 ^| findstr LISTENING') do taskkill /f /pid %a", 0, True

cmd = """" & nodeExe & """ server.mjs"
sh.Run cmd, 0, False