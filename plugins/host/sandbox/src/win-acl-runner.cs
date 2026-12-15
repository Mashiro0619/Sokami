// Standalone zero-dependency Windows zero-UAC restricted-token sandbox launcher for Sokami.
// Compiled on Windows with built-in .NET Framework 4.x `csc.exe` (C# 5 compatible, MIT license).
// Preserves Electron's `runAsNode: false` security fuse while working identically for `tool-shell`,
// `hooks`, and MCP `StdioClientTransport` with zero external Node.js dependency on end-user machines.
//
// Usage:
//   sokami-win-sandbox.exe --probe
//   sokami-win-sandbox.exe --mode <read-only|workspace-write> --workspace <dir> --temp <dir>
//       [--ws-sid <S-1-4-...>] [--tmp-sid <S-1-4-...>] [--integrity <auto|low|medium>]
//       -- <executable> [args...]

using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace SokamiWinSandbox
{
    internal static class Program
    {
        private const string RunnerTag = "sokami-win-sandbox";
        private const int RunnerFailExit = 127;

        private const uint TOKEN_ASSIGN_PRIMARY = 0x0001;
        private const uint TOKEN_DUPLICATE = 0x0002;
        private const uint TOKEN_QUERY = 0x0008;
        private const uint TOKEN_ADJUST_DEFAULT = 0x0080;

        private const uint DISABLE_MAX_PRIVILEGE = 0x1;
        private const uint WRITE_RESTRICTED = 0x8;

        private const uint SE_GROUP_LOGON_ID = 0xC0000000;
        private const uint SE_GROUP_INTEGRITY = 0x00000020;

        private const int TokenGroups = 2;
        private const int TokenDefaultDacl = 6;
        private const int TokenIntegrityLevel = 25;

        private const int WinWorldSid = 1;
        private const int WinLowLabelSid = 66;
        private const int SecurityMaxSidSize = 68;

        private const uint FILE_ALL_ACCESS = 0x001F01FF;
        private const int GRANT_ACCESS = 1;
        private const int NO_MULTIPLE_TRUSTEE = 0;
        private const int TRUSTEE_IS_SID = 0;
        private const int TRUSTEE_IS_UNKNOWN = 0;
        private const uint SUB_CONTAINERS_AND_OBJECTS_INHERIT = 0x3;
        private const uint ERROR_SUCCESS = 0;

        private const int UOI_NAME = 2;

        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        private const int JobObjectExtendedLimitInformation = 9;

        private const int STD_INPUT_HANDLE = -10;
        private const int STD_OUTPUT_HANDLE = -11;
        private const int STD_ERROR_HANDLE = -12;
        private const uint HANDLE_FLAG_INHERIT = 0x00000001;

        private const uint STARTF_USESHOWWINDOW = 0x00000001;
        private const uint STARTF_USESTDHANDLES = 0x00000100;
        private const short SW_HIDE = 0;
        private const uint CREATE_SUSPENDED = 0x00000004;
        private const uint INFINITE = 0xFFFFFFFF;
        private const uint WAIT_FAILED = 0xFFFFFFFF;

        [StructLayout(LayoutKind.Sequential)]
        private struct SID_AND_ATTRIBUTES
        {
            public IntPtr Sid;
            public uint Attributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct TOKEN_DEFAULT_DACL
        {
            public IntPtr DefaultDacl;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct TOKEN_MANDATORY_LABEL
        {
            public SID_AND_ATTRIBUTES Label;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct TRUSTEE
        {
            public IntPtr pMultipleTrustee;
            public int MultipleTrusteeOperation;
            public int TrusteeForm;
            public int TrusteeType;
            public IntPtr ptstrName;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct EXPLICIT_ACCESS
        {
            public uint grfAccessPermissions;
            public int grfAccessMode;
            public uint grfInheritance;
            public TRUSTEE Trustee;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public uint dwX;
            public uint dwY;
            public uint dwXSize;
            public uint dwYSize;
            public uint dwXCountChars;
            public uint dwYCountChars;
            public uint dwFillAttribute;
            public uint dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint GetCurrentThreadId();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr LocalFree(IntPtr hMem);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool SetEnvironmentVariable(string name, string value);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(
            IntPtr hJob,
            int infoClass,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr hProcess, uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int nStdHandle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr GetThreadDesktop(uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool GetUserObjectInformation(
            IntPtr hObj,
            int nIndex,
            IntPtr pvInfo,
            uint nLength,
            out uint lpnLengthNeeded);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(
            IntPtr tokenHandle,
            int tokenInformationClass,
            IntPtr tokenInformation,
            uint tokenInformationLength,
            out uint returnLength);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool SetTokenInformation(
            IntPtr tokenHandle,
            int tokenInformationClass,
            IntPtr tokenInformation,
            uint tokenInformationLength);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool CreateWellKnownSid(
            int wellKnownSidType,
            IntPtr domainSid,
            IntPtr pSid,
            ref uint cbSid);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool ConvertStringSidToSid(string stringSid, out IntPtr pSid);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool IsValidSid(IntPtr pSid);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern uint GetLengthSid(IntPtr pSid);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool CopySid(uint nDestinationSidLength, IntPtr pDestinationSid, IntPtr pSourceSid);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool CreateRestrictedToken(
            IntPtr existingTokenHandle,
            uint flags,
            uint disableSidCount,
            IntPtr sidsToDisable,
            uint deletePrivilegeCount,
            IntPtr privilegesToDelete,
            uint restrictedSidCount,
            IntPtr sidsToRestrict,
            out IntPtr newTokenHandle);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        private static extern uint SetEntriesInAcl(
            uint cCountOfExplicitEntries,
            ref EXPLICIT_ACCESS pListOfExplicitEntries,
            IntPtr oldAcl,
            out IntPtr newAcl);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CreateProcessAsUser(
            IntPtr hToken,
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        private static bool IsInvalidHandle(IntPtr h)
        {
            return h == IntPtr.Zero || h == new IntPtr(-1);
        }

        private static IntPtr MakeWellKnownSid(int sidType)
        {
            uint size = SecurityMaxSidSize;
            IntPtr sid = Marshal.AllocHGlobal((int)size);
            if (!CreateWellKnownSid(sidType, IntPtr.Zero, sid, ref size) || !IsValidSid(sid))
            {
                int err = Marshal.GetLastWin32Error();
                Marshal.FreeHGlobal(sid);
                throw new InvalidOperationException("CreateWellKnownSid failed: Win32 " + err);
            }
            return sid;
        }

        private static IntPtr ConvertSid(string sidStr)
        {
            IntPtr sid;
            if (!ConvertStringSidToSid(sidStr, out sid) || sid == IntPtr.Zero || !IsValidSid(sid))
            {
                int err = Marshal.GetLastWin32Error();
                if (sid != IntPtr.Zero) LocalFree(sid);
                throw new InvalidOperationException("ConvertStringSidToSid(" + sidStr + ") failed: Win32 " + err);
            }
            return sid;
        }

        private static IntPtr FindLogonSid(IntPtr token)
        {
            uint needed;
            GetTokenInformation(token, TokenGroups, IntPtr.Zero, 0, out needed);
            if (needed < (uint)IntPtr.Size)
            {
                throw new InvalidOperationException("GetTokenInformation(TokenGroups) size query failed: Win32 " + Marshal.GetLastWin32Error());
            }
            IntPtr buf = Marshal.AllocHGlobal((int)needed);
            try
            {
                if (!GetTokenInformation(token, TokenGroups, buf, needed, out needed))
                {
                    throw new InvalidOperationException("GetTokenInformation(TokenGroups) failed: Win32 " + Marshal.GetLastWin32Error());
                }
                int count = Marshal.ReadInt32(buf, 0);
                int offset = IntPtr.Size;
                int stride = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
                for (int i = 0; i < count; i++)
                {
                    IntPtr entryPtr = new IntPtr(buf.ToInt64() + offset + (long)i * stride);
                    SID_AND_ATTRIBUTES entry = (SID_AND_ATTRIBUTES)Marshal.PtrToStructure(entryPtr, typeof(SID_AND_ATTRIBUTES));
                    if (entry.Sid == IntPtr.Zero || (entry.Attributes & SE_GROUP_LOGON_ID) != SE_GROUP_LOGON_ID) continue;
                    uint sidLen = GetLengthSid(entry.Sid);
                    if (sidLen == 0) throw new InvalidOperationException("GetLengthSid failed: Win32 " + Marshal.GetLastWin32Error());
                    IntPtr copy = Marshal.AllocHGlobal((int)sidLen);
                    if (!CopySid(sidLen, copy, entry.Sid))
                    {
                        int err = Marshal.GetLastWin32Error();
                        Marshal.FreeHGlobal(copy);
                        throw new InvalidOperationException("CopySid failed: Win32 " + err);
                    }
                    return copy;
                }
                throw new InvalidOperationException("No logon SID found among " + count + " token groups");
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
        }

        private static void SetTokenDefaultDaclGrant(IntPtr token, IntPtr sidPtr)
        {
            uint needed;
            GetTokenInformation(token, TokenDefaultDacl, IntPtr.Zero, 0, out needed);
            if (needed == 0)
            {
                throw new InvalidOperationException("GetTokenInformation(TokenDefaultDacl) failed: Win32 " + Marshal.GetLastWin32Error());
            }
            IntPtr buf = Marshal.AllocHGlobal((int)needed);
            try
            {
                if (!GetTokenInformation(token, TokenDefaultDacl, buf, needed, out needed))
                {
                    throw new InvalidOperationException("GetTokenInformation(TokenDefaultDacl) failed: Win32 " + Marshal.GetLastWin32Error());
                }
                TOKEN_DEFAULT_DACL current = (TOKEN_DEFAULT_DACL)Marshal.PtrToStructure(buf, typeof(TOKEN_DEFAULT_DACL));
                if (current.DefaultDacl == IntPtr.Zero) throw new InvalidOperationException("Token carries no default DACL");

                EXPLICIT_ACCESS ea = new EXPLICIT_ACCESS();
                ea.grfAccessPermissions = FILE_ALL_ACCESS;
                ea.grfAccessMode = GRANT_ACCESS;
                ea.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
                ea.Trustee.pMultipleTrustee = IntPtr.Zero;
                ea.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
                ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
                ea.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
                ea.Trustee.ptstrName = sidPtr;

                IntPtr newAcl;
                uint res = SetEntriesInAcl(1, ref ea, current.DefaultDacl, out newAcl);
                if (res != ERROR_SUCCESS || newAcl == IntPtr.Zero)
                {
                    throw new InvalidOperationException("SetEntriesInAcl(default DACL) failed: Win32 " + res);
                }
                try
                {
                    TOKEN_DEFAULT_DACL next = new TOKEN_DEFAULT_DACL();
                    next.DefaultDacl = newAcl;
                    int nextSize = Marshal.SizeOf(typeof(TOKEN_DEFAULT_DACL));
                    IntPtr nextBuf = Marshal.AllocHGlobal(nextSize);
                    try
                    {
                        Marshal.StructureToPtr(next, nextBuf, false);
                        if (!SetTokenInformation(token, TokenDefaultDacl, nextBuf, (uint)nextSize))
                        {
                            throw new InvalidOperationException("SetTokenInformation(TokenDefaultDacl) failed: Win32 " + Marshal.GetLastWin32Error());
                        }
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(nextBuf);
                    }
                }
                finally
                {
                    LocalFree(newAcl);
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
        }

        private static void RestrictTokenIntegrity(IntPtr token, IntPtr lowLabelSid)
        {
            uint sidLen = GetLengthSid(lowLabelSid);
            if (sidLen == 0) throw new InvalidOperationException("GetLengthSid(Low) failed: Win32 " + Marshal.GetLastWin32Error());
            int structSize = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL));
            IntPtr buf = Marshal.AllocHGlobal(structSize + (int)sidLen);
            try
            {
                TOKEN_MANDATORY_LABEL tml = new TOKEN_MANDATORY_LABEL();
                tml.Label.Sid = lowLabelSid;
                tml.Label.Attributes = SE_GROUP_INTEGRITY;
                Marshal.StructureToPtr(tml, buf, false);
                if (!SetTokenInformation(token, TokenIntegrityLevel, buf, (uint)(structSize + (int)sidLen)))
                {
                    throw new InvalidOperationException("SetTokenInformation(TokenIntegrityLevel=Low) failed: Win32 " + Marshal.GetLastWin32Error());
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
        }

        private static string GetCurrentDesktopName()
        {
            IntPtr hDesktop = GetThreadDesktop(GetCurrentThreadId());
            if (hDesktop == IntPtr.Zero) return null;
            uint bufLen = 512;
            IntPtr buf = Marshal.AllocHGlobal((int)bufLen);
            try
            {
                uint needed;
                if (!GetUserObjectInformation(hDesktop, UOI_NAME, buf, bufLen, out needed)) return null;
                if (needed < 2 || needed > bufLen) return null;
                return Marshal.PtrToStringUni(buf, (int)((needed - 2) / 2));
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
        }

        private static string QuoteWindowsArg(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            bool needsQuotes = false;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (char.IsWhiteSpace(c) || c == '"')
                {
                    needsQuotes = true;
                    break;
                }
            }
            if (!needsQuotes) return arg;
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            for (int i = 0; i < arg.Length; i++)
            {
                int backslashes = 0;
                while (i < arg.Length && arg[i] == '\\')
                {
                    backslashes++;
                    i++;
                }
                if (i == arg.Length)
                {
                    sb.Append('\\', backslashes * 2);
                }
                else if (arg[i] == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                }
                else
                {
                    sb.Append('\\', backslashes);
                    sb.Append(arg[i]);
                }
            }
            sb.Append('"');
            return sb.ToString();
        }

        private static bool IsCmdExe(string program)
        {
            string fileName = Path.GetFileName(program);
            if (fileName == null) return false;
            return fileName.Equals("cmd.exe", StringComparison.OrdinalIgnoreCase)
                || fileName.Equals("cmd", StringComparison.OrdinalIgnoreCase);
        }

        private static string BuildWindowsCommandLine(string program, List<string> args)
        {
            if (IsCmdExe(program) && args.Count >= 2 && args[args.Count - 2].Equals("/c", StringComparison.OrdinalIgnoreCase))
            {
                string rawCmd = args[args.Count - 1];
                if (rawCmd.IndexOf('\r') < 0 && rawCmd.IndexOf('\n') < 0 && rawCmd.IndexOf('\0') < 0)
                {
                    StringBuilder prefix = new StringBuilder();
                    prefix.Append(QuoteWindowsArg(program));
                    for (int i = 0; i < args.Count - 1; i++)
                    {
                        prefix.Append(' ');
                        prefix.Append(QuoteWindowsArg(args[i]));
                    }
                    prefix.Append(' ');
                    prefix.Append(rawCmd);
                    return prefix.ToString();
                }
            }
            StringBuilder full = new StringBuilder();
            full.Append(QuoteWindowsArg(program));
            for (int i = 0; i < args.Count; i++)
            {
                full.Append(' ');
                full.Append(QuoteWindowsArg(args[i]));
            }
            return full.ToString();
        }

        private static IntPtr BuildRestrictedToken(
            IntPtr currentTok,
            string mode,
            string wsSidStr,
            string tmpSidStr,
            string integrity,
            List<IntPtr> localFreed,
            List<IntPtr> hglobalFreed)
        {
            IntPtr logonSid = FindLogonSid(currentTok);
            hglobalFreed.Add(logonSid);
            IntPtr worldSid = MakeWellKnownSid(WinWorldSid);
            hglobalFreed.Add(worldSid);
            IntPtr lowLabelSid = MakeWellKnownSid(WinLowLabelSid);
            hglobalFreed.Add(lowLabelSid);

            List<IntPtr> restricting = new List<IntPtr>();
            restricting.Add(logonSid);
            restricting.Add(worldSid);
            IntPtr defaultDaclSid = worldSid;

            if (mode == "workspace-write")
            {
                if (string.IsNullOrEmpty(wsSidStr) || string.IsNullOrEmpty(tmpSidStr))
                {
                    throw new InvalidOperationException("workspace-write mode requires --ws-sid and --tmp-sid");
                }
                IntPtr wsSid = ConvertSid(wsSidStr);
                localFreed.Add(wsSid);
                IntPtr tmpSid = ConvertSid(tmpSidStr);
                localFreed.Add(tmpSid);
                restricting.Add(wsSid);
                restricting.Add(tmpSid);
                defaultDaclSid = wsSid;
            }
            else if (!string.IsNullOrEmpty(tmpSidStr))
            {
                // read-only mode keeps workspace read-only while permitting writes to the isolated per-session tempDir.
                IntPtr tmpSid = ConvertSid(tmpSidStr);
                localFreed.Add(tmpSid);
                restricting.Add(tmpSid);
                defaultDaclSid = tmpSid;
            }

            int stride = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
            IntPtr arrBuf = Marshal.AllocHGlobal(stride * restricting.Count);
            hglobalFreed.Add(arrBuf);
            for (int i = 0; i < restricting.Count; i++)
            {
                SID_AND_ATTRIBUTES item = new SID_AND_ATTRIBUTES();
                item.Sid = restricting[i];
                item.Attributes = 0;
                Marshal.StructureToPtr(item, new IntPtr(arrBuf.ToInt64() + (long)i * stride), false);
            }

            IntPtr restrictedTok;
            if (!CreateRestrictedToken(
                currentTok,
                DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED,
                0,
                IntPtr.Zero,
                0,
                IntPtr.Zero,
                (uint)restricting.Count,
                arrBuf,
                out restrictedTok))
            {
                throw new InvalidOperationException("CreateRestrictedToken failed: Win32 " + Marshal.GetLastWin32Error());
            }

            SetTokenDefaultDaclGrant(restrictedTok, defaultDaclSid);
            bool shouldLower = integrity == "low";
            if (integrity == "auto")
            {
                string desktop = GetCurrentDesktopName();
                shouldLower = desktop == null || desktop.Equals("Default", StringComparison.OrdinalIgnoreCase);
            }
            if (shouldLower)
            {
                RestrictTokenIntegrity(restrictedTok, lowLabelSid);
            }
            return restrictedTok;
        }

        private static int RunProbe()
        {
            IntPtr currentTok = IntPtr.Zero;
            IntPtr restrictedTok = IntPtr.Zero;
            List<IntPtr> localFreed = new List<IntPtr>();
            List<IntPtr> hglobalFreed = new List<IntPtr>();
            try
            {
                uint access = TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT;
                if (!OpenProcessToken(GetCurrentProcess(), access, out currentTok))
                {
                    throw new InvalidOperationException("OpenProcessToken failed: Win32 " + Marshal.GetLastWin32Error());
                }
                restrictedTok = BuildRestrictedToken(currentTok, "read-only", null, null, "auto", localFreed, hglobalFreed);
                return 0;
            }
            finally
            {
                if (restrictedTok != IntPtr.Zero) CloseHandle(restrictedTok);
                if (currentTok != IntPtr.Zero) CloseHandle(currentTok);
                for (int i = 0; i < localFreed.Count; i++) LocalFree(localFreed[i]);
                for (int i = 0; i < hglobalFreed.Count; i++) Marshal.FreeHGlobal(hglobalFreed[i]);
            }
        }

        private static string ToLongPath(string path)
        {
            if (string.IsNullOrEmpty(path) || path.StartsWith(@"\\?\")) return path;
            if (path.Length < 248) return path;
            if (path.StartsWith(@"\\")) return @"\\?\UNC\" + path.Substring(2);
            return @"\\?\" + path;
        }

        public static int Main(string[] args)
        {
            try
            {
                // Opt out of legacy .NET 4.x MAX_PATH=260 blocks so deep workspace paths >260 chars work cleanly (F-P1-22).
                AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
                AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
                if (args.Length == 1 && args[0] == "--probe")
                {
                    return RunProbe();
                }

                string mode = null;
                string workspace = null;
                string tempDir = null;
                string wsSidStr = null;
                string tmpSidStr = null;
                string integrity = "auto";
                int idx = 0;

                for (; idx < args.Length; idx++)
                {
                    string tok = args[idx];
                    if (tok == "--")
                    {
                        idx++;
                        break;
                    }
                    if (tok == "--skip-dacls") continue;
                    if (idx + 1 >= args.Length) throw new ArgumentException("missing value after " + tok);
                    string val = args[++idx];
                    if (tok == "--mode") mode = val;
                    else if (tok == "--workspace") workspace = val;
                    else if (tok == "--temp") tempDir = val;
                    else if (tok == "--ws-sid") wsSidStr = val;
                    else if (tok == "--tmp-sid") tmpSidStr = val;
                    else if (tok == "--lock-dir") { /* accepted for argv parity */ }
                    else if (tok == "--integrity")
                    {
                        if (val != "auto" && val != "low" && val != "medium")
                        {
                            throw new ArgumentException("invalid --integrity: " + val);
                        }
                        integrity = val;
                    }
                    else throw new ArgumentException("unknown option: " + tok);
                }

                if (mode != "read-only" && mode != "workspace-write")
                {
                    throw new ArgumentException("invalid --mode: " + (mode ?? "<null>"));
                }
                if (string.IsNullOrEmpty(workspace) || !Directory.Exists(ToLongPath(workspace)))
                {
                    throw new ArgumentException("--workspace must be an existing directory");
                }
                if (string.IsNullOrEmpty(tempDir) || !Directory.Exists(ToLongPath(tempDir)))
                {
                    throw new ArgumentException("--temp must be an existing directory");
                }
                if (idx >= args.Length || string.IsNullOrEmpty(args[idx]))
                {
                    throw new ArgumentException("missing executable after --");
                }

                string childProgram = args[idx];
                List<string> childArgs = new List<string>();
                for (int i = idx + 1; i < args.Length; i++) childArgs.Add(args[i]);

                SetConsoleCtrlHandler(IntPtr.Zero, true);
                SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", null);
                SetEnvironmentVariable("TEMP", tempDir);
                SetEnvironmentVariable("TMP", tempDir);
                SetEnvironmentVariable("TMPDIR", tempDir);

                IntPtr currentTok = IntPtr.Zero;
                IntPtr restrictedTok = IntPtr.Zero;
                IntPtr job = IntPtr.Zero;
                IntPtr hProcess = IntPtr.Zero;
                IntPtr hThread = IntPtr.Zero;
                List<IntPtr> localFreed = new List<IntPtr>();
                List<IntPtr> hglobalFreed = new List<IntPtr>();

                try
                {
                    uint access = TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT;
                    if (!OpenProcessToken(GetCurrentProcess(), access, out currentTok))
                    {
                        throw new InvalidOperationException("OpenProcessToken failed: Win32 " + Marshal.GetLastWin32Error());
                    }
                    restrictedTok = BuildRestrictedToken(currentTok, mode, wsSidStr, tmpSidStr, integrity, localFreed, hglobalFreed);

                    job = CreateJobObject(IntPtr.Zero, null);
                    if (job == IntPtr.Zero)
                    {
                        throw new InvalidOperationException("CreateJobObject failed: Win32 " + Marshal.GetLastWin32Error());
                    }
                    JOBOBJECT_EXTENDED_LIMIT_INFORMATION jobInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                    jobInfo.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                    int jobInfoSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                    IntPtr jobInfoPtr = Marshal.AllocHGlobal(jobInfoSize);
                    hglobalFreed.Add(jobInfoPtr);
                    Marshal.StructureToPtr(jobInfo, jobInfoPtr, false);
                    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, jobInfoPtr, (uint)jobInfoSize))
                    {
                        throw new InvalidOperationException("SetInformationJobObject failed: Win32 " + Marshal.GetLastWin32Error());
                    }

                    IntPtr hIn = GetStdHandle(STD_INPUT_HANDLE);
                    IntPtr hOut = GetStdHandle(STD_OUTPUT_HANDLE);
                    IntPtr hErr = GetStdHandle(STD_ERROR_HANDLE);
                    if (!IsInvalidHandle(hIn)) SetHandleInformation(hIn, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
                    if (!IsInvalidHandle(hOut)) SetHandleInformation(hOut, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
                    if (!IsInvalidHandle(hErr)) SetHandleInformation(hErr, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);

                    STARTUPINFO si = new STARTUPINFO();
                    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
                    si.wShowWindow = SW_HIDE;
                    si.hStdInput = hIn;
                    si.hStdOutput = hOut;
                    si.hStdError = hErr;

                    PROCESS_INFORMATION pi;
                    StringBuilder cmdLine = new StringBuilder(BuildWindowsCommandLine(childProgram, childArgs));
                    string launchCwd = ToLongPath(Environment.CurrentDirectory);
                    if (!CreateProcessAsUser(
                        restrictedTok,
                        null,
                        cmdLine,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        true,
                        CREATE_SUSPENDED,
                        IntPtr.Zero,
                        launchCwd,
                        ref si,
                        out pi))
                    {
                        throw new InvalidOperationException("CreateProcessAsUser(\"" + childProgram + "\") failed: Win32 " + Marshal.GetLastWin32Error());
                    }

                    hProcess = pi.hProcess;
                    hThread = pi.hThread;
                    if (hProcess == IntPtr.Zero || hThread == IntPtr.Zero)
                    {
                        throw new InvalidOperationException("CreateProcessAsUser returned null handle");
                    }

                    if (!AssignProcessToJobObject(job, hProcess))
                    {
                        int err = Marshal.GetLastWin32Error();
                        TerminateProcess(hProcess, 1);
                        throw new InvalidOperationException("AssignProcessToJobObject failed: Win32 " + err);
                    }

                    if (ResumeThread(hThread) == 0xFFFFFFFF)
                    {
                        int err = Marshal.GetLastWin32Error();
                        TerminateProcess(hProcess, 1);
                        throw new InvalidOperationException("ResumeThread failed: Win32 " + err);
                    }
                    CloseHandle(hThread);
                    hThread = IntPtr.Zero;

                    if (WaitForSingleObject(hProcess, INFINITE) == WAIT_FAILED)
                    {
                        throw new InvalidOperationException("WaitForSingleObject failed: Win32 " + Marshal.GetLastWin32Error());
                    }
                    uint exitCode;
                    if (!GetExitCodeProcess(hProcess, out exitCode))
                    {
                        throw new InvalidOperationException("GetExitCodeProcess failed: Win32 " + Marshal.GetLastWin32Error());
                    }
                    return unchecked((int)exitCode);
                }
                finally
                {
                    if (hThread != IntPtr.Zero) CloseHandle(hThread);
                    if (hProcess != IntPtr.Zero) CloseHandle(hProcess);
                    if (job != IntPtr.Zero) CloseHandle(job);
                    if (restrictedTok != IntPtr.Zero) CloseHandle(restrictedTok);
                    if (currentTok != IntPtr.Zero) CloseHandle(currentTok);
                    for (int i = 0; i < localFreed.Count; i++) LocalFree(localFreed[i]);
                    for (int i = 0; i < hglobalFreed.Count; i++) Marshal.FreeHGlobal(hglobalFreed[i]);
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine(RunnerTag + ": " + ex.Message);
                return RunnerFailExit;
            }
        }
    }
}
