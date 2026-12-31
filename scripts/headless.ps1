# Windows: runs a program on its own desktop that is never shown, so test apps and everything they open stay invisible.
# A window outside the monitors is not enough: window managers (tiling) and the taskbar still see it and move the user's windows.
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/headless.ps1 <exe> [args]
# Waits for the program and returns its exit code; when this script ends or is killed, the whole process tree ends too.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class Headless {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo {
    public int cb; public string reserved, desktop, title;
    public int x, y, xSize, ySize, xChars, yChars, fill, flags; public short show, cbReserved2;
    public IntPtr reserved2, stdIn, stdOut, stdErr;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)]
  struct JobLimits {
    public long processTime, jobTime; public uint flags; public UIntPtr minSet, maxSet; public uint active;
    public UIntPtr affinity; public uint priority, scheduling;
    public ulong io1, io2, io3, io4, io5, io6; public UIntPtr mem1, mem2, mem3, mem4;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr security);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref StartupInfo si, out ProcessInfo pi);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits info, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out int code);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);

  static void Check(bool ok) { if (!ok) throw new Win32Exception(); }

  public static int Run(string cmd, string dir) {
    // The handle stays open until the end: a desktop goes away with its last handle and thread.
    Check(CreateDesktopW("atelier-test", IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero) != IntPtr.Zero); // GENERIC_ALL
    var job = CreateJobObjectW(IntPtr.Zero, null);
    var limits = new JobLimits { flags = 0x2000 }; // KILL_ON_JOB_CLOSE
    Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)));
    var si = new StartupInfo { desktop = "winsta0\\atelier-test", flags = 0x100, stdIn = GetStdHandle(-10), stdOut = GetStdHandle(-11), stdErr = GetStdHandle(-12) };
    si.cb = Marshal.SizeOf(si);
    ProcessInfo pi;
    // CREATE_SUSPENDED | CREATE_NO_WINDOW: into the job before it can start children, console hidden.
    Check(CreateProcessW(null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, true, 0x08000004, IntPtr.Zero, dir, ref si, out pi));
    if (!AssignProcessToJobObject(job, pi.process)) { var e = new Win32Exception(); TerminateProcess(pi.process, 1); throw e; }
    ResumeThread(pi.thread);
    WaitForSingleObject(pi.process, 0xFFFFFFFF);
    int code;
    GetExitCodeProcess(pi.process, out code);
    return code;
  }
}
'@
$cmd = ($args | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' } else { $_ } }) -join ' '
exit [Headless]::Run($cmd, (Get-Location).ProviderPath)
