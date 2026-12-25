' Hidden launcher for the YS7 session renew task (no console window).
' 2026-12-25: task YS7AppSessionRenew runs every 5 min via ys7app_renew_task.cmd.
' It uses an interactive token (renew must start the MuMu GUI), so cmd popped a black window
' every 5 minutes. This wrapper launches it with window style 0 (hidden).
Dim fso, sh, base, q, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
q = Chr(34)
base = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = q & base & "\ys7app_renew_task.cmd" & q
sh.Run cmd, 0, True
Set sh = Nothing
Set fso = Nothing
