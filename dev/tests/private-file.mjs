import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { stat } from 'node:fs/promises';

export async function checkPrivateFile(path) {
  if (process.platform !== 'win32') {
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    return;
  }
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      [
        "$ErrorActionPreference = 'Stop'",
        '$acl = [IO.File]::GetAccessControl($env:FT_TEST_FILE, [Security.AccessControl.AccessControlSections]::Access)',
        '$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
        '$rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])',
        "$allowed = @($me, 'S-1-3-4', 'S-1-5-18')",
        "if (!$acl.AreAccessRulesProtected -or !$rules.Count) { throw 'Missing private DACL' }",
        "foreach ($r in $rules) { if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -notin $allowed) { throw 'Non-private file' } }",
      ].join('; '),
    ],
    { windowsHide: true, env: { ...process.env, FT_TEST_FILE: path } },
  );
}
