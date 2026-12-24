import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// A signalled process does not guarantee NTFS has released its image.
// Require an exclusive read before moving the entire installation directory.
export async function waitForImageRelease(path) {
  await promisify(execFile)(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; $clock=[Diagnostics.Stopwatch]::StartNew(); " +
        "while ($true) { try { [IO.File]::Open($env:FT_IMAGE,'Open','Read','None').Dispose(); break } " +
        'catch { if (($_.Exception.GetBaseException().HResult -band 65535) -ne 32 -or $clock.ElapsedMilliseconds -ge 2000) { throw }; Start-Sleep -Milliseconds 25 } }',
    ],
    { windowsHide: true, env: { ...process.env, FT_IMAGE: path }, timeout: 10000 },
  );
}

// Node's SIGTERM uses TerminateProcess on Windows. The isolated test event
// exercises the same graceful shutdown as Quit, including storage flushes.
export async function stopWindows(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Invalid test process');
  await promisify(execFile)(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; $e=[Threading.EventWaitHandle]::OpenExisting('Local\\FeedTorrent-Isolated-Quit-" +
        pid +
        "'); try { if (!$e.Set()) { throw 'Quit failed' } } finally { $e.Dispose() }",
    ],
    { windowsHide: true, timeout: 10000 },
  );
}
