import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative, sep, delimiter, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ACTION_TOKEN = randomBytes(18).toString('hex');

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  '.cache',
  'target',
]);

const MAX_THUMB_BYTES = 25 * 1024 * 1024;

function getRoots() {
  // Only explicitly configured project roots are visible; there is no home scan.
  const candidates = (process.env.WORKSPACE_FINDER_ROOTS || '').split(delimiter)
    .filter(Boolean).map((value, i) => ({
      id: i === 0 ? 'primary' : `project-${i + 1}`,
      label: basename(resolve(value)), path: resolve(value),
    }));
  const out = [];
  for (const c of candidates) {
    try {
      if (existsSync(c.path)) {
        out.push({ ...c, real: realpathSync(c.path) });
      }
    } catch {
      // ignore inaccessible root
    }
  }
  return out;
}

function resolveAllowed(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return null;
  let real;
  try {
    real = realpathSync(targetPath);
  } catch {
    return null;
  }
  const normalize = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
  const lower = normalize(real);
  for (const root of getRoots()) {
    const rLower = normalize(root.real);
    const prefix = rLower.endsWith(sep) ? rLower : rLower + sep;
    if (lower === rLower || lower.startsWith(prefix)) {
      return { real, root };
    }
  }
  return null;
}

function buildBreadcrumbs(realDir, root) {
  const crumbs = [{ name: root.id, path: root.real }];
  const rel = relative(root.real, realDir);
  if (!rel || rel === '.') return crumbs;
  const parts = rel.split(sep).filter(Boolean);
  let acc = root.real;
  for (const p of parts) {
    acc = join(acc, p);
    crumbs.push({ name: p, path: acc });
  }
  return crumbs;
}

function describeEntry(fullPath, name, root) {
  if (!resolveAllowed(fullPath)) return null;
  let st;
  try {
    st = statSync(fullPath);
  } catch {
    return null;
  }
  const isDir = st.isDirectory();
  const ext = isDir ? '' : extname(name).toLowerCase();
  const isImage = !isDir && Boolean(IMAGE_MIME[ext]);
  const relDir = relative(root.real, dirname(fullPath)).replace(/\\/g, '/');
  return {
    name,
    path: fullPath,
    uri: pathToFileURL(fullPath).href,
    isDir,
    ext,
    isImage,
    size: isDir ? 0 : st.size,
    mtime: st.mtimeMs,
    rootId: root.id,
    relDir: relDir === '' ? root.id : `${root.id}/${relDir}`,
  };
}

function listDirectory(targetDir) {
  const roots = getRoots();
  if (!roots.length) return { error: '未找到可用工作区目录', roots: [], items: [] };
  const resolved = targetDir ? resolveAllowed(targetDir) : { real: roots[0].real, root: roots[0] };
  if (!resolved) return { error: '目标路径不在工作区白名单内或不存在', roots, items: [] };

  const { real, root } = resolved;
  let names = [];
  try {
    names = readdirSync(real);
  } catch (err) {
    return { error: `无法读取目录: ${err.message}`, roots, items: [] };
  }

  const items = [];
  for (const name of names) {
    if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
    if (name === 'desktop.ini' || name === 'Thumbs.db' || name === '.DS_Store') continue;
    const item = describeEntry(join(real, name), name, root);
    if (item) items.push(item);
  }

  const parentReal = real.toLowerCase() === root.real.toLowerCase() ? null : dirname(real);

  return {
    roots: roots.map((r) => ({ id: r.id, label: r.label, path: r.real })),
    rootId: root.id,
    currentDir: real,
    currentUri: pathToFileURL(real).href,
    parentDir: parentReal,
    breadcrumbs: buildBreadcrumbs(real, root),
    items,
  };
}

function scanRecent() {
  const roots = getRoots();
  const files = [];
  const folderTouch = new Map(); // folderPath -> { name, path, relPath, mtime, count, rootId }

  function walk(dir, root, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const name = ent.name;
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      if (ent.isDirectory()) {
        walk(full, root, depth + 1);
      } else if (ent.isFile()) {
        const item = describeEntry(full, name, root);
        if (!item) continue;
        files.push(item);
        if (dir.toLowerCase() !== root.real.toLowerCase()) {
          const prev = folderTouch.get(dir);
          const relFolder = `${root.id}/${relative(root.real, dir).replace(/\\/g, '/')}`;
          if (!prev || item.mtime > prev.mtime) {
            folderTouch.set(dir, {
              name: basename(dir),
              path: dir,
              relPath: relFolder,
              mtime: item.mtime,
              count: (prev?.count || 0) + 1,
              rootId: root.id,
            });
          } else {
            prev.count += 1;
          }
        }
      }
    }
  }

  for (const r of roots) {
    walk(r.real, r, 0);
  }

  files.sort((a, b) => b.mtime - a.mtime);
  const recentFolders = [...folderTouch.values()].sort((a, b) => b.mtime - a.mtime).slice(0, 10);
  const recentImages = files.filter((f) => f.isImage).slice(0, 30);
  const recentFiles = files.slice(0, 36);

  return {
    roots: roots.map((r) => ({ id: r.id, label: r.label, path: r.real })),
    recentFolders,
    recentImages,
    recentFiles,
  };
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function runPowerShellSta(script, extraEnv = {}) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', script],
      {
        env: cleanEnv(extraEnv),
        windowsHide: true,
        timeout: 10000,
      },
      (err, stdout, stderr) => {
        if (err) resolve({ ok: false, error: (stderr || err.message || '').trim() });
        else resolve({ ok: true, stdout: (stdout || '').trim() });
      }
    );
  });
}

const PS_SH_REVEAL = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinShellReveal {
    [DllImport("user32.dll")]
    public static extern bool AllowSetForegroundWindow(int dwProcessId);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern int SHParseDisplayName(string pszName, IntPtr pbc, out IntPtr ppidl, uint sfgaoIn, out uint psfgaoOut);
    [DllImport("shell32.dll")]
    public static extern int SHOpenFolderAndSelectItems(IntPtr pidlFolder, uint cidl, IntPtr[] apidl, uint dwFlags);
    [DllImport("ole32.dll")]
    public static extern void CoTaskMemFree(IntPtr pv);

    public static int Reveal(string fullPath) {
        AllowSetForegroundWindow(-1);
        IntPtr pidl = IntPtr.Zero;
        uint attrs = 0;
        int hr = SHParseDisplayName(fullPath, IntPtr.Zero, out pidl, 0, out attrs);
        if (hr != 0 || pidl == IntPtr.Zero) return hr != 0 ? hr : -1;
        try {
            return SHOpenFolderAndSelectItems(pidl, 0, null, 0);
        } finally {
            CoTaskMemFree(pidl);
        }
    }
}
"@
$target = $env:WF_TARGET
$isDir  = $env:WF_IS_DIR -eq '1'
if ($isDir) {
    [void][WinShellReveal]::AllowSetForegroundWindow(-1)
    Start-Process explorer.exe -ArgumentList ('"' + $target + '"')
} else {
    $hr = [WinShellReveal]::Reveal($target)
    if ($hr -ne 0) {
        Start-Process explorer.exe -ArgumentList ('/select,"' + $target + '"')
    }
}
`;

async function performAction(kind, targetPath) {
  const resolved = resolveAllowed(targetPath);
  if (!resolved) return { ok: false, error: '路径不在工作区白名单内或文件不存在' };
  const { real } = resolved;
  let isDir = false;
  try {
    isDir = statSync(real).isDirectory();
  } catch {
    return { ok: false, error: '无法访问目标文件' };
  }

  console.log(`[finder] performAction kind=${kind} path=${real}`);

  if (kind === 'reveal') {
    const res = await runPowerShellSta(PS_SH_REVEAL, { WF_TARGET: real, WF_IS_DIR: isDir ? '1' : '0' });
    return res.ok
      ? { ok: true, message: isDir ? `已在资源管理器打开: ${basename(real)}` : `已打开目录并高亮选中: ${basename(real)}` }
      : res;
  }

  if (kind === 'open_dir') {
    const folder = isDir ? real : dirname(real);
    const res = await runPowerShellSta(PS_SH_REVEAL, { WF_TARGET: folder, WF_IS_DIR: '1' });
    return res.ok ? { ok: true, message: `已打开所在目录: ${basename(folder)}` } : res;
  }

  if (kind === 'open_default') {
    const res = await runPowerShellSta('Start-Process -FilePath $env:WF_TARGET', { WF_TARGET: real });
    return res.ok ? { ok: true, message: `已用默认程序打开: ${basename(real)}` } : res;
  }

  if (kind === 'open_vscode') {
    const codeExe = join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe');
    if (!existsSync(codeExe)) {
      return { ok: false, error: '未检测到本地 VS Code 安装路径' };
    }
    const workDir = isDir ? real : dirname(real);
    const args = isDir ? ['-n', real] : [workDir, real];
    const child = spawn(codeExe, args, { env: cleanEnv(), detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true, message: `已在 VS Code 中打开: ${basename(real)}` };
  }

  if (kind === 'copy_file') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$col = New-Object System.Collections.Specialized.StringCollection',
      '[void]$col.Add($env:WF_TARGET)',
      '[System.Windows.Forms.Clipboard]::SetFileDropList($col)',
    ].join('; ');
    const res = await runPowerShellSta(ps, { WF_TARGET: real });
    return res.ok
      ? { ok: true, message: `已复制原文件「${basename(real)}」，可直接去网页/聊天框按 Ctrl+V 粘贴！` }
      : res;
  }

  if (kind === 'copy_path') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '[System.Windows.Forms.Clipboard]::SetText($env:WF_TARGET)',
    ].join('; ');
    const res = await runPowerShellSta(ps, { WF_TARGET: real });
    return res.ok ? { ok: true, message: `已复制完整路径: ${real}` } : res;
  }

  if (kind === 'pin_quick_access') {
    const folder = isDir ? real : dirname(real);
    const ps = [
      '$sh = New-Object -ComObject Shell.Application',
      '$ns = $sh.Namespace($env:WF_TARGET)',
      'if (-not $ns) { throw "目录无效" }',
      '$ns.Self.InvokeVerb("pintohome")',
    ].join('; ');
    const res = await runPowerShellSta(ps, { WF_TARGET: folder });
    return res.ok ? { ok: true, message: `已将「${basename(folder)}」固定到资源管理器左侧「快速访问」！` } : res;
  }

  return { ok: false, error: `未知操作: ${kind}` };
}

const app = new SidecarApp();

app.page('/', () => {
  const html = readFileSync(join(__dirname, 'index.html'), 'utf-8');
  return html.replace('__WF_ACTION_TOKEN__', ACTION_TOKEN);
});

app.api('/styles.css', () => new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), {
  contentType: 'text/css',
  headers: { 'Cache-Control': 'no-store' },
}), 'GET');

app.api('/app.js', () => new Response(readFileSync(join(__dirname, 'app.js'), 'utf-8'), {
  contentType: 'application/javascript',
  headers: { 'Cache-Control': 'no-store' },
}), 'GET');

app.api('/api/list', (data) => listDirectory(typeof data?.dir === 'string' ? data.dir : ''), 'GET');
app.api('/api/recent', () => scanRecent(), 'GET');

app.api('/api/thumb', (data) => {
  const notFound = () => new Response('not found', { status: 404 });
  const target = typeof data?.path === 'string' ? data.path : '';
  const resolved = resolveAllowed(target);
  if (!resolved) return notFound();
  const ext = extname(resolved.real).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) return notFound();
  try {
    const st = statSync(resolved.real);
    if (!st.isFile() || st.size > MAX_THUMB_BYTES) return notFound();
    return new Response(readFileSync(resolved.real), {
      contentType: mime,
      headers: { 'Cache-Control': 'private, max-age=30' },
    });
  } catch {
    return notFound();
  }
}, 'GET');

app.api('/api/action', async (data) => {
  const kind = typeof data?.kind === 'string' ? data.kind : '';
  const target = typeof data?.path === 'string' ? data.path : '';
  return await performAction(kind, target);
}, 'POST');

app.api('/api/action', async (data) => {
  if (!data || data.wftoken !== ACTION_TOKEN) {
    return { ok: false, error: 'Unauthorized wftoken' };
  }
  const kind = typeof data.kind === 'string' ? data.kind : '';
  const target = typeof data.path === 'string' ? data.path : '';
  return await performAction(kind, target);
}, 'GET');

app.run();
