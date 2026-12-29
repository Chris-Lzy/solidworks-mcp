// Diagnostic test verifying the PowerShell COM fallback worker blocks ExitApp without touching SOLIDWORKS.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const res = spawnSync(psExe, ['-STA', '-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'sw-com-worker.ps1')], {
  input: '{"id":1,"tool":"sw_api_call","args":{"target":"app","member":"ExitApp"}}\n',
  encoding: 'utf8',
  windowsHide: true,
});
console.log('EXIT:', res.status);
console.log('STDOUT:', res.stdout);
console.log('STDERR:', res.stderr);
const parsed = JSON.parse((res.stdout || '').trim().split(/\r?\n/).pop() || '{}');
if (parsed.ok !== false || !String(parsed.error || '').includes('Blocked')) {
  console.error('FAIL: expected ExitApp to be blocked by PowerShell fallback worker');
  process.exit(1);
}
console.log('PASS: PowerShell fallback worker properly blocked ExitApp.');
