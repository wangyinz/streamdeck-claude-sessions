# Read the current desktop's process tree. Only return command lines for CLI candidates.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$session = (Get-Process -Id $PID).SessionId
$processes = Get-CimInstance Win32_Process -Filter "SessionId = $session" -Property Name,ProcessId,ParentProcessId,CreationDate,CommandLine
$rows = @(foreach ($p in $processes) {
	$candidate = $p.Name -in 'node.exe', 'bun.exe', 'claude.exe', 'codex.exe'
	$command = if ($candidate) { $p.CommandLine } else { '' }
	$window = if ($p.Name -in 'WindowsTerminal.exe','WindowsTerminalPreview.exe','powershell.exe','pwsh.exe','cmd.exe','wezterm-gui.exe','mintty.exe','alacritty.exe','conhost.exe','OpenConsole.exe','claude.exe','codex.exe') {
		Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
	}
	[PSCustomObject]@{
		pid = $p.ProcessId
		ppid = $p.ParentProcessId
		name = $p.Name
		command = $command
		start = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().Ticks.ToString() } else { '' }
		visible = [bool]($window -and $window.MainWindowHandle -ne [IntPtr]::Zero)
		title = if ($window) { $window.MainWindowTitle } else { '' }
	}
})

# Only associate local writer locks with processes that have them open. Do not take a lock
# or open the user's historical conversations. Restart Manager is used for owner queries only.
$owners = @()
$lockDir = Join-Path $env:CODEX_HOME 'thread-writer-locks'
if (($rows.name -contains 'codex.exe') -and (Test-Path -LiteralPath $lockDir -PathType Container)) {
	try {
		Add-Type -Path (Join-Path $env:SD_HELPER_DIR 'FileOwners.cs')
		$locks = Get-ChildItem -LiteralPath $lockDir -File -Filter '*.lock' |
			Where-Object { $_.BaseName -match '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' } |
			Select-Object -First 32
		$owners = @(foreach ($file in $locks) {
			foreach ($owner in [FileOwners]::Read($file.FullName)) {
				[PSCustomObject]@{ pid = $owner; id = $file.BaseName }
			}
		})
	} catch { [Console]::Error.WriteLine('Unable to query Codex lock owners') }
}
[PSCustomObject]@{ processes = $rows; owners = $owners } | ConvertTo-Json -Compress -Depth 4
