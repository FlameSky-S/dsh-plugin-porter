import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { PorterError } from './profile.mjs';

const MAX_EXTRACTED_BYTES = 8 * 1024 * 1024 * 1024;

function runProcess(command, args, extraEnv, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    let stdout = '';
    let stderr = '';
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        // ignore
      }
      finish({ ok: false, code: null, stdout, stderr, reason: 'timeout' });
    }, timeoutMs);
    try {
      child = spawn(command, args, {
        env: { ...process.env, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish({ ok: false, code: null, stdout, stderr, reason: String(error?.message || error) });
      return;
    }
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 64 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => finish({ ok: false, code: null, stdout, stderr, reason: String(error?.message || error) }));
    child.on('close', (code) => finish({
      ok: code === 0,
      code,
      stdout,
      stderr,
      reason: code === 0 ? null : `exit ${code}`,
    }));
  });
}

function psQuoteEnv(name) {
  return `$env:${name}`;
}

async function runPowerShell(script, env, timeoutMs) {
  const result = await runProcess(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    env,
    timeoutMs,
  );
  if (result.ok) return result;
  const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(-3).join(' ');
  throw new PorterError(
    `PowerShell ZIP operation failed${detail ? `: ${detail}` : ''}`,
    500,
  );
}

/**
 * Create a zip archive of sourceDir. The archive contains the contents of
 * sourceDir at its root (no extra top-level folder). Windows uses .NET's
 * ZipFile with UTF-8 entry names; other platforms fall back to `zip`.
 */
export async function createZipArchive(sourceDir, zipPath) {
  const source = path.resolve(sourceDir);
  const dest = path.resolve(zipPath);
  if (source === dest) throw new PorterError('ZIP source and destination are the same path.', 400);
  const stat = await fsp.stat(source).catch(() => null);
  if (!stat?.isDirectory()) throw new PorterError(`ZIP source is not a directory: ${source}`, 400);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.rm(dest, { force: true }).catch(() => {});

  if (process.platform === 'win32') {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$ProgressPreference = 'SilentlyContinue'",
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `[System.IO.Compression.ZipFile]::CreateFromDirectory(${psQuoteEnv('PORTER_ZIP_SOURCE')}, ${psQuoteEnv('PORTER_ZIP_DEST')}, [System.IO.Compression.CompressionLevel]::Optimal, $false, [System.Text.Encoding]::UTF8)`,
    ].join('; ');
    await runPowerShell(script, { PORTER_ZIP_SOURCE: source, PORTER_ZIP_DEST: dest }, 15 * 60 * 1000);
  } else {
    const result = await runProcess('zip', ['-q', '-r', '-X', dest, '.'], {}, 15 * 60 * 1000);
    if (!result.ok) {
      throw new PorterError(`zip command failed: ${(result.stderr || result.reason || '').trim()}`, 500);
    }
  }

  const out = await fsp.stat(dest).catch(() => null);
  if (!out?.isFile() || out.size === 0) throw new PorterError('ZIP archive was not created.', 500);
  return { zipPath: dest, bytes: out.size };
}

/**
 * Extract zipPath into destDir. Every entry is resolved and checked to stay
 * inside destDir; archives that expand past MAX_EXTRACTED_BYTES are rejected.
 * Windows uses .NET ZipFile; other platforms use `unzip` (symlinks are checked
 * by the caller before any file is trusted).
 */
export async function extractZipArchive(zipPath, destDir) {
  const source = path.resolve(zipPath);
  const dest = path.resolve(destDir);
  const stat = await fsp.stat(source).catch(() => null);
  if (!stat?.isFile()) throw new PorterError(`ZIP file not found: ${source}`, 400);
  await fsp.mkdir(dest, { recursive: true });

  if (process.platform === 'win32') {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$ProgressPreference = 'SilentlyContinue'",
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `$zip = [System.IO.Compression.ZipFile]::OpenRead(${psQuoteEnv('PORTER_ZIP_SOURCE')})`,
      'try {',
      `  $root = [System.IO.Path]::GetFullPath(${psQuoteEnv('PORTER_ZIP_DEST')}).TrimEnd('\\') + '\\'`,
      '  [System.IO.Directory]::CreateDirectory($env:PORTER_ZIP_DEST) | Out-Null',
      '  [long]$total = 0',
      '  foreach ($entry in $zip.Entries) {',
      '    $name = $entry.FullName',
      '    $full = [System.IO.Path]::GetFullPath((Join-Path $env:PORTER_ZIP_DEST $name))',
      '    if (-not $full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) { throw "Zip entry escapes destination: $name" }',
      '    if ([string]::IsNullOrEmpty($entry.Name)) { [System.IO.Directory]::CreateDirectory($full) | Out-Null; continue }',
      '    $total += $entry.Length',
      `    if ($total -gt ${MAX_EXTRACTED_BYTES}) { throw 'Zip expands beyond the 8 GiB safety limit' }`,
      '    $parent = [System.IO.Path]::GetDirectoryName($full)',
      '    if ($parent) { [System.IO.Directory]::CreateDirectory($parent) | Out-Null }',
      '    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $full, $true)',
      '  }',
      '} finally { $zip.Dispose() }',
    ].join('\n');
    await runPowerShell(script, { PORTER_ZIP_SOURCE: source, PORTER_ZIP_DEST: dest }, 15 * 60 * 1000);
    return { extractedDir: dest };
  }

  const result = await runProcess('unzip', ['-q', '-o', source, '-d', dest], {}, 15 * 60 * 1000);
  if (!result.ok) throw new PorterError(`unzip failed: ${(result.stderr || result.reason || '').trim()}`, 500);
  return { extractedDir: dest };
}

export async function removeZipArchive(zipPath) {
  await fsp.rm(zipPath, { force: true }).catch(() => {});
}
