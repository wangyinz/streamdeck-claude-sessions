using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

// Windows Restart Manager can report which processes hold a file without
// opening the file or changing its sharing/locking state.
public static class FileOwners {
	[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
	private struct ProcessInfo {
		public uint pid;
		public System.Runtime.InteropServices.ComTypes.FILETIME started;
		[MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string application;
		[MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string service;
		public uint type, status, session;
		public int restartable;
	}

	[DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
	private static extern uint RmStartSession(out uint handle, uint flags, StringBuilder key);
	[DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
	private static extern uint RmRegisterResources(uint handle, uint count, string[] paths, uint nApps, IntPtr apps, uint nServices, IntPtr services);
	[DllImport("rstrtmgr.dll")]
	private static extern uint RmGetList(uint handle, out uint needed, ref uint count, [In, Out] ProcessInfo[] apps, ref uint reason);
	[DllImport("rstrtmgr.dll")]
	private static extern uint RmEndSession(uint handle);

	public static List<uint> Read(string path) {
		var result = new List<uint>();
		uint handle;
		if (RmStartSession(out handle, 0, new StringBuilder(33)) != 0) return result;
		try {
			if (RmRegisterResources(handle, 1, new [] { path }, 0, IntPtr.Zero, 0, IntPtr.Zero) != 0) return result;
			uint needed, count = 16, reason = 0;
			var processes = new ProcessInfo[count];
			if (RmGetList(handle, out needed, ref count, processes, ref reason) == 0) {
				for (int i = 0; i < count; i++) result.Add(processes[i].pid);
			}
			return result;
		} finally { RmEndSession(handle); }
	}
}
