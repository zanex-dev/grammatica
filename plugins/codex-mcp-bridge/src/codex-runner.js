// Codex CLI 进程调度、跨实例任务协同注册表（命名管道 IPC）、安全 Git Diff 预提取与 JSONL 流管理（v1.1 硬化版）

import { spawn } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_ROOT = path.resolve(__dirname, '..');

export const SUPPORTED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent', 'max'];
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_JSONL_LINE_CHARS = 2 * 1024 * 1024; // 2M chars
export const MAX_FINAL_OUTPUT_CHARS = 512 * 1024; // 512K chars
export const MAX_STDERR_TAIL_CHARS = 128 * 1024; // 128K ring tail
export const MAX_PROMPT_FILE_BYTES = 512 * 1024; // 512 KiB
export const MAX_CATALOG_BYTES = 4 * 1024 * 1024; // 4 MiB

export const HEADLESS_BASE_DEVELOPER_INSTRUCTIONS = [
  'You are running headless via MCP as a backend engineering worker invoked by an upstream orchestrator (NOT chatting directly with the human user).',
  'Override any cute persona, roleplay, or kaomoji rules from user-level AGENTS.md while strictly honoring its technical verification and local tool-catalog rules.',
  'When using browser MCP tools, NEVER spawn subagents to open parallel browser tabs; use at most ONE temporary background tab and close it immediately before finishing.',
  'Write self-contained technical Markdown with explicit subjects, file paths, and operational details (no dangling pronouns or cryptic shorthand), and never swallow errors silently.',
].join(' ');

export const STRICT_READONLY_GUARDRAIL_INSTRUCTIONS = [
  'TASK INTENT: READ-ONLY INVESTIGATION / DIAGNOSIS / REVIEW.',
  'You have full host inspection capabilities (reading files across drives, querying local services/APIs/named pipes, running read-only diagnostic commands/network probes, and inspecting browser state via MCP).',
  'Do NOT create, edit, delete, move, stage, or commit project/system files, and do NOT mutate active service or OS configurations.',
].join(' ');

export const DELEGATE_GUARDRAIL_INSTRUCTIONS = [
  'Mandatory Execution Guardrails:',
  '1) Strict Scope: Touch ONLY the explicitly allowed target files/paths. Never modify unrelated configs, active services, or user clipboard.',
  '2) Surgical Minimalism & Clean Stop: Make the smallest clean change that satisfies the requirement. Do NOT invent unrequested safety wrappers, fallback scripts, timers, or speculative abstractions; once the requested deliverables and checks pass, finish immediately without running unrequested full-disk scans or unrelated module tests.',
  '3) Fail-Fast: On missing credentials, permission denials, CAPTCHAs, or unexpected live-environment conflicts, STOP immediately and report the exact blocker.',
].join(' ');

// 本进程拥有的活跃任务：jobId -> LocalJobEntry
const localJobs = new Map();

export function getRuntimeDir(env = process.env) {
  const custom = env.CODEX_BRIDGE_RUNTIME_DIR;
  return custom ? path.resolve(custom) : path.join(BRIDGE_ROOT, '.runtime');
}

function getJobsDir(env = process.env) {
  return path.join(getRuntimeDir(env), 'jobs');
}

function getCompletedDir(env = process.env) {
  return path.join(getRuntimeDir(env), 'completed');
}

function getTmpOutputDir(env = process.env) {
  return path.join(getRuntimeDir(env), 'tmp');
}

function ensureRuntimeDirs(env = process.env) {
  fs.mkdirSync(getJobsDir(env), { recursive: true, mode: 0o700 });
  fs.mkdirSync(getCompletedDir(env), { recursive: true, mode: 0o700 });
  fs.mkdirSync(getTmpOutputDir(env), { recursive: true, mode: 0o700 });
}

function makeControlEndpoint(jobId, env = process.env) {
  const namespace = env.CODEX_BRIDGE_PIPE_NAMESPACE || getRuntimeDir(env);
  if (process.platform === 'win32') {
    const ns = crypto.createHash('sha1').update(namespace).digest('hex').slice(0, 8);
    return `\\\\.\\pipe\\codex-mcp-${ns}-${jobId}`;
  }
  const sockHash = crypto.createHash('sha1').update(`${namespace}:${jobId}`).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `cmcp-${sockHash}.sock`);
}

/**
 * 显式配置的 CODEX_HOME / CODEX_CLI_PATH 若不存在必须直接报错（禁止静默回退掩盖配置错误）
 */
export function resolveCodexHome(env = process.env) {
  if (env.CODEX_HOME !== undefined && env.CODEX_HOME !== '') {
    const explicit = path.resolve(env.CODEX_HOME);
    if (!fs.existsSync(explicit) || !fs.statSync(explicit).isDirectory()) {
      throw new Error(`Configured CODEX_HOME directory does not exist: ${explicit}`);
    }
    return explicit;
  }
  return path.join(os.homedir(), '.codex');
}

export function resolveEffectiveSandbox(sandbox, env = process.env) {
  if (typeof sandbox === 'string' && sandbox.trim()) {
    return sandbox.trim();
  }
  const fromEnv = typeof env?.CODEX_MCP_SANDBOX_MODE === 'string' ? env.CODEX_MCP_SANDBOX_MODE.trim() : '';
  return fromEnv || undefined;
}

export function resolveCodexBinary(env = process.env) {
  if (env.CODEX_CLI_PATH !== undefined && env.CODEX_CLI_PATH !== '') {
    const explicit = path.resolve(env.CODEX_CLI_PATH);
    if (!fs.existsSync(explicit) || !fs.statSync(explicit).isFile()) {
      throw new Error(`Configured CODEX_CLI_PATH binary does not exist: ${explicit}`);
    }
    return explicit;
  }
  const candidates = process.platform === 'win32'
    ? [
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Codex', 'resources', 'codex.exe'),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Codex', 'app', 'resources', 'codex.exe'),
        process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Codex', 'resources', 'codex.exe'),
      ].filter(Boolean)
    : ['/Applications/Codex.app/Contents/Resources/codex', '/usr/local/bin/codex', '/opt/homebrew/bin/codex'];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  for (const dir of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const names = process.platform === 'win32' ? ['codex.exe'] : ['codex'];
    for (const n of names) {
      const p = path.join(dir, n);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    }
  }
  return null;
}

/**
 * 仅允许直启可信原生二进制（.exe / POSIX 可执行文件）或 Node 脚本（.js/.mjs/.cjs 供测试夹具使用）。
 * 彻底移除脆弱的 cmd.exe .cmd/.bat 字符串拼接分支，消除多层引号与环境变量展开注入面。
 */
export function prepareSpawnTarget(binPath, args) {
  const resolved = path.resolve(binPath);
  const lower = resolved.toLowerCase();
  if (process.platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'))) {
    throw new Error(`Batch wrapper "${resolved}" is not supported; point CODEX_CLI_PATH directly to codex.exe.`);
  }
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return { command: process.execPath, args: [resolved, ...args] };
  }
  return { command: resolved, args };
}

function stripTomlInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inDouble && ch === '#') {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

/**
 * 解析 $CODEX_HOME/config.toml 顶层默认模型与全部 [mcp_servers.<key>] 表头（支持带点引号键如 [mcp_servers."foo.bar"]）。
 * 若配置文件存在但读取失败，直接抛错拒绝静默放行子 MCP。
 */
export function readUserCodexConfig(codexHome = resolveCodexHome()) {
  const cfgPath = path.join(codexHome, 'config.toml');
  const info = {
    configPath: cfgPath,
    defaultModel: null,
    defaultEffort: null,
    defaultSandbox: null,
    mcpServerNames: [],
  };
  if (!fs.existsSync(cfgPath)) return info;

  const raw = fs.readFileSync(cfgPath, 'utf8');
  let inTopLevel = true;
  let multilineDelim = null;
  const mcpSet = new Set();

  for (const rawLine of raw.split(/\r?\n/)) {
    if (multilineDelim) {
      if (rawLine.includes(multilineDelim)) multilineDelim = null;
      continue;
    }
    if (rawLine.includes('"""')) {
      const count = rawLine.split('"""').length - 1;
      if (count % 2 === 1) multilineDelim = '"""';
    } else if (rawLine.includes("'''")) {
      const count = rawLine.split("'''").length - 1;
      if (count % 2 === 1) multilineDelim = "'''";
    }

    const line = stripTomlInlineComment(rawLine);
    if (!line) continue;

    if (line.startsWith('[')) {
      inTopLevel = false;
      const bodyMatch = line.match(/^\[\[?\s*mcp_servers\s*\.\s*(.+?)\s*\]?\]$/);
      if (bodyMatch) {
        const rest = bodyMatch[1];
        let keyName = null;
        if (rest.startsWith('"')) {
          const m = rest.match(/^"((?:\\.|[^"\\])+)"/);
          if (m) keyName = JSON.parse(`"${m[1]}"`);
        } else if (rest.startsWith("'")) {
          const m = rest.match(/^'([^']+)'/);
          if (m) keyName = m[1];
        } else {
          const m = rest.match(/^([A-Za-z0-9_-]+)/);
          if (m) keyName = m[1];
        }
        if (keyName) mcpSet.add(keyName);
      }
      continue;
    }

    if (inTopLevel) {
      const mModel = line.match(/^model\s*=\s*["']([^"']+)["']$/);
      if (mModel) info.defaultModel = mModel[1];
      const mEffort = line.match(/^model_reasoning_effort\s*=\s*["']([^"']+)["']$/);
      if (mEffort) info.defaultEffort = mEffort[1];
      const mSandbox = line.match(/^sandbox_mode\s*=\s*["']([^"']+)["']$/);
      if (mSandbox) info.defaultSandbox = mSandbox[1];
    }
  }

  info.mcpServerNames = [...mcpSet];
  return info;
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function spawnAsync(command, args, { cwd, env, input, timeoutMs = 8000, maxStdoutBytes = 10 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let overflowed = false;
    let timedOut = false;

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: env || process.env,
        stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      return resolve({ ok: false, status: -1, stdout: '', stderr: err.message, error: err });
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {}
    }, timeoutMs);
    timer.unref?.();

    const finish = (status, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: !err && !timedOut && !overflowed && status === 0,
        status: status ?? -1,
        stdout,
        stderr,
        timedOut,
        overflowed,
        error: err || null,
      });
    };

    child.stdout.on('data', (str) => {
      const b = Buffer.byteLength(str, 'utf8');
      if (stdoutBytes + b > maxStdoutBytes) {
        overflowed = true;
        try {
          child.kill('SIGKILL');
        } catch {}
        return;
      }
      stdoutBytes += b;
      stdout += str;
    });

    child.stderr.on('data', (str) => {
      if (stderr.length < 65536) stderr += str;
    });

    child.on('error', (err) => finish(-1, err));
    child.on('close', (code) => finish(code, null));

    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input, 'utf8');
    }
  });
}

export async function killProcessTreeAsync(pid, { processGroup = false } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { ok: false, error: 'invalid pid' };
  if (!processGroup && !isProcessAlive(pid)) return { ok: true, alreadyExited: true };

  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
    const res = await spawnAsync(taskkill, ['/pid', String(pid), '/T', '/F'], { timeoutMs: 5000 });
    const aliveAfter = isProcessAlive(pid);
    return {
      ok: res.ok,
      aliveAfter,
      stderr: res.stderr.trim(),
    };
  }

  try {
    process.kill(processGroup ? -pid : pid, 'SIGKILL');
  } catch (err) {
    if (err?.code !== 'ESRCH') return { ok: false, error: err.message };
  }
  return { ok: true, aliveAfter: isProcessAlive(pid) };
}

let writeSeq = 0;
const fileLockErrors = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function retryFileOperation(operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation();
    } catch (err) {
      if (!fileLockErrors.has(err.code) || attempt >= 7) throw err;
      await delay(Math.min(10 * 2 ** attempt, 100));
    }
  }
}

function unlinkIfPresent(file) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

async function writeAtomicJson(file, record) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${++writeSeq}.tmp`);
  const payload = JSON.stringify(record, null, 2);
  try {
    await retryFileOperation(() => fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 }));
    await retryFileOperation(() => fs.renameSync(tmp, file));
  } catch (err) {
    await retryFileOperation(() => unlinkIfPresent(tmp));
    throw err;
  }
}

function writeJobShardFile(jobEntry) {
  if (jobEntry.finishing) return;
  if (jobEntry.snapshotWrite) {
    jobEntry.snapshotDirty = true;
    return jobEntry.snapshotWrite;
  }
  const jobFile = path.join(getJobsDir(), `${jobEntry.jobId}.json`);
  const first = writeAtomicJson(jobFile, jobShardRecord(jobEntry));
  jobEntry.snapshotWrite = (async () => {
    try {
      await first;
      while (jobEntry.snapshotDirty) {
        jobEntry.snapshotDirty = false;
        await writeAtomicJson(jobFile, jobShardRecord(jobEntry));
      }
    } finally {
      jobEntry.snapshotWrite = null;
    }
  })();
  jobEntry.snapshotWrite.catch((err) => console.error(`[${jobEntry.jobId}] Active snapshot: ${err.message}`));
  return first;
}

function jobShardRecord(jobEntry) {
  return {
    jobId: jobEntry.jobId,
    ownerPid: process.pid,
    ownerToken: jobEntry.ownerToken,
    pipePath: jobEntry.pipePath,
    requestId: jobEntry.requestId ?? null,
    tool: jobEntry.tool,
    pid: jobEntry.pid ?? null,
    sessionId: jobEntry.sessionId ?? null,
    persisted: Boolean(jobEntry.persisted),
    cwd: jobEntry.cwd ?? null,
    model: jobEntry.model,
    effort: jobEntry.effort,
    startedAt: jobEntry.startedAt,
    startedMillis: jobEntry.startedMillis,
    lastActivityAt: jobEntry.lastActivityAt,
    state: jobEntry.state,
    lastEvent: jobEntry.lastEvent,
    rolloutPath: jobEntry.rolloutPath ?? null,
    updatedAt: new Date().toISOString(),
  };
}

const MAX_COMPLETED_RECORDS = 40;
const COMPLETED_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const RETAINED_SUFFIX = '.completed.json';

function completedFiles() {
  const primary = fs.readdirSync(getCompletedDir())
    .filter((f) => f.endsWith('.json') && !f.startsWith('.')).map((f) => path.join(getCompletedDir(), f));
  const retained = fs.readdirSync(getJobsDir())
    .filter((f) => f.endsWith(RETAINED_SUFFIX)).map((f) => path.join(getJobsDir(), f));
  return [...primary, ...retained];
}

async function writeCompletedJobRecord(record) {
  const completedDir = getCompletedDir();
  const jobFile = path.join(getJobsDir(), `${record.jobId}.json`);
  try {
    await writeAtomicJson(path.join(completedDir, `${record.jobId}.json`), record);
  } catch (err) {
    // 保留可供其他实例取回的终态，即使 completed 所在目录持续无法写入。
    const retained = path.join(getJobsDir(), record.jobId + RETAINED_SUFFIX);
    await writeAtomicJson(retained, { ...record, archiveError: err.message });
    console.error(`[${record.jobId}] Result retained in ${retained}: ${err.message}`);
  }
  try {
    await retryFileOperation(() => unlinkIfPresent(jobFile));
    const files = completedFiles()
      .map((file) => {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        return stat && { file, time: stat.mtimeMs };
      })
      .filter(Boolean)
      .sort((a, b) => b.time - a.time || a.file.localeCompare(b.file));
    for (const [i, entry] of files.entries()) {
      if (i >= MAX_COMPLETED_RECORDS || Date.now() - entry.time > COMPLETED_TTL_MS) {
        const name = path.basename(entry.file);
        const active = name.endsWith(RETAINED_SUFFIX) ? name.slice(0, -RETAINED_SUFFIX.length) + '.json' : name;
        await retryFileOperation(() => unlinkIfPresent(path.join(getJobsDir(), active)));
        await retryFileOperation(() => unlinkIfPresent(entry.file));
      }
    }
  } catch (err) {
    console.error(`[${record.jobId}] Registry cleanup: ${err.message}`);
  }
}

function readRegistryJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null; // 目录枚举后，其他进程已归档或淘汰该分片
    if (err instanceof SyntaxError) {
      console.error(`Invalid JSON in registry file: ${file}`);
      return null;
    }
    throw err;
  }
}

function readCompletedJobs({ jobId, sessionId } = {}) {
  if (jobId) {
    const name = path.basename(String(jobId));
    const rec = readRegistryJson(path.join(getCompletedDir(), name + '.json')) ??
      readRegistryJson(path.join(getJobsDir(), name + RETAINED_SUFFIX));
    return rec?.jobId === jobId && (!sessionId || rec.sessionId === sessionId) ? [rec] : [];
  }
  return completedFiles().map(readRegistryJson).filter((rec) => rec && (!sessionId || rec.sessionId === sessionId))
    .sort((a, b) => b.finishedMillis - a.finishedMillis);
}

async function cleanOrphanTmpFiles() {
  const registryTmp = /^\.job-[a-z0-9-]+(?:\.completed)?(?:\.json)?\.(\d+)\.\d+\.tmp$/i;
  for (const [dir, pattern] of [[getJobsDir(), registryTmp], [getCompletedDir(), registryTmp],
    [getTmpOutputDir(), /^codex-last-(\d+)-/]]) {
    try {
      for (const file of fs.readdirSync(dir)) {
        const owner = file.match(pattern);
        if (owner && !isProcessAlive(Number(owner[1]))) {
          await retryFileOperation(() => unlinkIfPresent(path.join(dir, file)));
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`Temporary file cleanup in ${dir}: ${err.message}`);
    }
  }
}

const MAX_CONTROL_FRAME_BYTES = 8192;

// 控制连接只作一次请求应答。按字节切出首帧后立即解除监听，粘在后面的帧不能再次触发动作。
function readControlFrame(socket, onFrame, onOverflow) {
  const chunks = [];
  let size = 0;
  function onData(chunk) {
    const nl = chunk.indexOf(10);
    const piece = nl < 0 ? chunk : chunk.subarray(0, nl);
    size += piece.length;
    if (size > MAX_CONTROL_FRAME_BYTES) {
      socket.off('data', onData);
      onOverflow();
      return;
    }
    chunks.push(piece);
    if (nl >= 0) {
      socket.off('data', onData);
      onFrame(Buffer.concat(chunks, size).toString('utf8'));
    }
  }
  socket.on('data', onData);
}

function startJobControlServer(jobEntry) {
  return new Promise((resolve, reject) => {
    const idleSockets = new Set();
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      idleSockets.add(socket);
      socket.once('close', () => idleSockets.delete(socket));
      socket.setTimeout(2500, () => socket.destroy());
      socket.on('error', () => socket.destroy());
      socket.once('end', () => {
        if (idleSockets.has(socket) && !socket.writableEnded) socket.end();
      });
      const reply = (result) => {
        if (!socket.destroyed) socket.end(`${JSON.stringify(result)}\n`, () => socket.destroy());
      };
      readControlFrame(socket, async (line) => {
        let req;
        try {
          req = JSON.parse(line);
        } catch {
          return reply({ ok: false, error: 'invalid json' });
        }
        if (req?.token !== jobEntry.ownerToken) return reply({ ok: false, error: 'unauthorized' });
        if (req.action !== 'cancel') return reply({ ok: false, error: 'unknown action' });
        idleSockets.delete(socket);
        socket.setTimeout(0);
        try {
          reply(await jobEntry.terminate('Cancelled via cross-instance cancel_codex IPC', { cancelledByTool: true }));
        } catch (err) {
          reply({ ok: false, exitConfirmed: false, error: err.message });
        }
      }, () => socket.destroy());
    });

    server.destroyIdleSockets = () => {
      for (const socket of idleSockets) socket.destroy();
    };
    server.once('error', reject);
    server.listen(jobEntry.pipePath, () => {
      server.off('error', reject);
      server.on('error', (err) => console.error(`[${jobEntry.jobId}] Control server: ${err.message}`));
      server.unref();
      resolve(server);
    });
  });
}

function sendIpcCancel(pipePath, ownerToken, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const socket = net.createConnection(pipePath);
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(val);
    };
    const timer = setTimeout(() => done({ ok: false, error: 'IPC cancel timed out waiting for owner confirmation' }), timeoutMs);
    timer.unref();

    socket.once('connect', () => socket.write(`${JSON.stringify({ action: 'cancel', token: ownerToken })}\n`));
    readControlFrame(socket, (line) => {
      try {
        const res = JSON.parse(line);
        if (typeof res?.ok === 'boolean') return done(res);
      } catch (err) {
        return done({ ok: false, error: `Malformed IPC reply: ${err.message}` });
      }
      done({ ok: false, error: 'Malformed IPC reply' });
    }, () => done({ ok: false, error: 'Oversize IPC reply' }));
    socket.once('error', (err) => done({ ok: false, error: err.message, code: err.code }));
    socket.once('close', () => done({ ok: false, error: 'IPC owner closed before confirmation' }));
  });
}

function readAllJobShards() {
  ensureRuntimeDirs();
  const dir = getJobsDir();
  const records = [];
  const files = fs.readdirSync(dir);
  // 先枚举 jobs，再枚举 completed。归档后即使旧分片仍被锁定，终态也可立即读取。
  const archived = new Set(fs.readdirSync(getCompletedDir()));
  for (const f of files) {
    if (f.endsWith(RETAINED_SUFFIX)) archived.add(f.slice(0, -RETAINED_SUFFIX.length) + '.json');
  }
  for (const f of files) {
    if (!f.endsWith('.json') || f.endsWith(RETAINED_SUFFIX) || f.startsWith('.') || archived.has(f)) continue;
    const full = path.join(dir, f);
    const rec = readRegistryJson(full);
    if (typeof rec?.jobId === 'string') records.push({ ...rec, _shardPath: full });
  }
  return records;
}

function safeReaddirDesc(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

export function findRolloutFileBySessionId(sessionId, codexHome = resolveCodexHome()) {
  if (!sessionId || !UUID_REGEX.test(sessionId)) return null;
  const sessionsRoot = path.join(codexHome, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return null;

  const exactSuffixRegex = new RegExp(`(?:^|[-_])${sessionId}\\.jsonl$`, 'i');
  for (const y of safeReaddirDesc(sessionsRoot)) {
    const yDir = path.join(sessionsRoot, y);
    for (const m of safeReaddirDesc(yDir)) {
      const mDir = path.join(yDir, m);
      for (const d of safeReaddirDesc(mDir)) {
        const dDir = path.join(mDir, d);
        let files = [];
        try {
          files = fs.readdirSync(dDir);
        } catch {
          continue;
        }
        const hit = files.find((f) => exactSuffixRegex.test(f));
        if (hit) return path.join(dDir, hit);
      }
    }
  }
  return null;
}

export function readRolloutSessionMeta(rolloutPath) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return null;
  let fd = null;
  try {
    fd = fs.openSync(rolloutPath, 'r');
    const chunkSize = 65536;
    const maxHeaderBytes = 4 * 1024 * 1024; // 4 MiB，兼容内嵌超长 base_instructions 的 session_meta 首行
    const chunks = [];
    let totalBytes = 0;
    let position = 0;
    // 额外两字节只用于区分正好到达上限时的 CRLF、LF、EOF 与超长正文。
    while (totalBytes < maxHeaderBytes + 2) {
      const toRead = Math.min(chunkSize, maxHeaderBytes + 2 - totalBytes);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, position);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const nlIdx = slice.indexOf(0x0a); // '\n'
      if (nlIdx !== -1) {
        chunks.push(slice.subarray(0, nlIdx));
        totalBytes += nlIdx;
        break;
      }
      chunks.push(slice);
      totalBytes += bytesRead;
      position += bytesRead;
    }

    if (chunks.length === 0) return null;
    let header = Buffer.concat(chunks, totalBytes);
    if (header.at(-1) === 13) header = header.subarray(0, -1);
    if (header.length > maxHeaderBytes) return null;
    const firstLine = header.toString('utf8');
    if (!firstLine) return null;
    const obj = JSON.parse(firstLine);
    return obj?.type === 'session_meta' ? obj.payload || null : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * 脱敏尾读 rollout 事件摘要：修复 bytesRead 边界、按前一字节是否为 LF 决定是否丢首行、finally 关闭 fd、绝不泄露函数实参。
 */
export function tailRolloutSummary(rolloutPath, maxLines = 8) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return [];
  let fd = null;
  try {
    const stat = fs.statSync(rolloutPath);
    if (stat.size === 0) return [];
    const maxWindow = 65536;
    const startOffset = Math.max(0, stat.size - maxWindow);
    // 多读前 1 字节以精确判断 startOffset 是否恰好落在行首
    const readOffset = startOffset > 0 ? startOffset - 1 : 0;
    const toRead = stat.size - readOffset;
    const buf = Buffer.alloc(toRead);
    fd = fs.openSync(rolloutPath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, toRead, readOffset);
    if (bytesRead <= 0) return [];

    let slice = buf.subarray(0, bytesRead);
    let dropFirstPartialLine = false;
    if (startOffset > 0) {
      const prevByteIsLf = slice[0] === 0x0a;
      slice = slice.subarray(1);
      dropFirstPartialLine = !prevByteIsLf;
    }

    const rawLines = slice.toString('utf8').split(/\r?\n/);
    const effectiveLines = (dropFirstPartialLine ? rawLines.slice(1) : rawLines).filter(Boolean);
    const summaries = [];
    for (const line of effectiveLines) {
      try {
        const obj = JSON.parse(line);
        const ts = typeof obj.timestamp === 'string' ? obj.timestamp.slice(11, 19) : '';
        if (obj.type === 'response_item' && obj.payload?.type === 'function_call') {
          summaries.push(`[${ts}] tool_call ${obj.payload.name || 'unknown'}`);
        } else if (obj.type === 'event_msg' && obj.payload?.type) {
          summaries.push(`[${ts}] event ${obj.payload.type}`);
        }
      } catch {
        // 忽略尾部尚未刷完的半行
      }
    }
    return summaries.slice(-maxLines);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * 跨进程任务快照巡检：聚合 `.runtime/jobs/*.json` 中所有实例的活跃任务，清理已失活孤儿碎片，避免跨实例失明。
 */
export function getActiveJobsSnapshot({ jobId, sessionId, includeRolloutTail = true } = {}) {
  const shards = readAllJobShards();
  const activeList = [];
  let totalActiveCount = 0;
  const nowMs = Date.now();

  for (const s of shards) {
    const ownerAlive = isProcessAlive(s.ownerPid);
    const childAlive = s.pid ? isProcessAlive(s.pid) : false;

    // 若 owner 与 child 均已退出，顺手清理陈旧崩溃残留分片
    if (!ownerAlive && !childAlive) {
      try {
        fs.unlinkSync(s._shardPath);
      } catch {}
      continue;
    }

    totalActiveCount++;
    if (jobId && s.jobId !== jobId) continue;
    if (sessionId && s.sessionId !== sessionId) continue;

    const rolloutPath = s.rolloutPath || (s.sessionId ? findRolloutFileBySessionId(s.sessionId) : null);
    const lastActMs = s.lastActivityAt ? Date.parse(s.lastActivityAt) : s.startedMillis || nowMs;
    activeList.push({
      jobId: s.jobId,
      ownerPid: s.ownerPid,
      isLocalInstance: s.ownerPid === process.pid,
      requestId: s.requestId ?? null,
      tool: s.tool,
      state: !ownerAlive ? 'orphaned_owner_dead' : s.state || 'running',
      pid: s.pid ?? null,
      processAlive: childAlive,
      sessionId: s.sessionId ?? null,
      persisted: Boolean(s.persisted),
      cwd: s.cwd ?? null,
      model: s.model,
      effort: s.effort,
      elapsedSeconds: Math.max(0, Math.round((nowMs - (s.startedMillis || nowMs)) / 1000)),
      idleSeconds: Number.isFinite(lastActMs) ? Math.max(0, Math.round((nowMs - lastActMs) / 1000)) : null,
      lastActivityAt: s.lastActivityAt,
      lastEvent: s.lastEvent,
      rolloutPath,
      recentRolloutEvents: includeRolloutTail && rolloutPath ? tailRolloutSummary(rolloutPath, 6) : [],
    });
  }

  // 若指定了 jobId 或 sessionId 且当前不再处于活跃列表，优先查询已完工后台任务记录
  if ((jobId || sessionId) && activeList.length === 0) {
    const completedMatches = readCompletedJobs({ jobId, sessionId });
    if (completedMatches.length > 0) {
      const latest = completedMatches[0];
      return {
        totalActiveCount,
        matchedCount: 0,
        status: latest.isError ? 'failed' : 'completed',
        completedJob: latest,
        jobs: [],
      };
    }

    if (sessionId) {
      const rolloutPath = findRolloutFileBySessionId(sessionId);
      if (rolloutPath) {
        const meta = readRolloutSessionMeta(rolloutPath);
        return {
          totalActiveCount,
          matchedCount: 0,
          status: 'history_found',
          historicalSession: {
            sessionId,
            originator: meta?.originator ?? null,
            cwd: meta?.cwd ?? null,
            rolloutPath,
            recentRolloutEvents: includeRolloutTail ? tailRolloutSummary(rolloutPath, 10) : [],
          },
          jobs: [],
        };
      }
      return {
        totalActiveCount,
        matchedCount: 0,
        status: 'unknown_session',
        jobs: [],
      };
    }

    return {
      totalActiveCount,
      matchedCount: 0,
      status: 'unknown_job',
      jobs: [],
    };
  }

  const recentCompleted = !jobId && !sessionId
    ? readCompletedJobs().slice(0, 5).map((r) => ({
        jobId: r.jobId,
        tool: r.tool,
        state: r.isError ? 'failed' : 'completed',
        sessionId: r.sessionId ?? null,
        persisted: Boolean(r.persisted),
        elapsedSeconds: r.elapsedSeconds ?? null,
        finishedAt: r.finishedAt,
      }))
    : undefined;

  return {
    totalActiveCount,
    matchedCount: activeList.length,
    status: activeList.length > 0 ? 'running' : 'idle',
    jobs: activeList,
    ...(recentCompleted && recentCompleted.length > 0 ? { recentCompleted } : {}),
  };
}

/**
 * 进程内零 LLM 开销阻塞等待：供 `status_codex({ wait: true })` 直接静候 `async: true` 任务完工并返回结果。
 * 若等待期间收到宿主 `signal` 中断（如用户插话发新消息），仅退出本次等待，绝不终止后台 Codex 进程。
 */
export async function waitForJobsCompletion({ jobId, sessionId, timeoutSeconds = 0, signal, pollMs = 400 } = {}) {
  const deadline = timeoutSeconds > 0 ? Date.now() + timeoutSeconds * 1000 : Infinity;
  ensureRuntimeDirs();
  let wake;
  const watchers = [];
  const onAbort = () => wake?.();
  signal?.addEventListener('abort', onAbort, { once: true });
  let snap;
  let lockAttempts = 0;
  try {
    // 先订阅两个终态发布位置，再取快照。丢失文件通知时仍可轮询恢复。
    for (const [dir, suffix] of [[getCompletedDir(), '.json'], [getJobsDir(), RETAINED_SUFFIX]]) {
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_event, file) => {
          if (!file || (jobId ? file === jobId + suffix : file.endsWith(suffix))) wake?.();
        });
        watcher.once('error', (err) => {
          console.error(`Registry watch failed for ${dir}: ${err.message}`);
          watcher.close();
          wake?.();
        });
        watchers.push(watcher);
      } catch (err) {
        console.error(`Registry watch unavailable for ${dir}: ${err.message}`);
      }
    }
    for (;;) {
      let interval = pollMs;
      try {
        snap = getActiveJobsSnapshot({ jobId, sessionId, includeRolloutTail: true });
        if ((jobId || sessionId ? snap.matchedCount : snap.totalActiveCount) === 0) return snap;
        lockAttempts = 0;
      } catch (err) {
        if (!fileLockErrors.has(err.code) || lockAttempts >= 7) throw err;
        interval = Math.min(10 * 2 ** lockAttempts++, 100);
      }
      if (signal?.aborted) return { ...snap, waitInterrupted: true, waitInterruptReason: 'aborted' };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ...snap, waitTimedOut: true };
      await new Promise((resolve) => {
        const timer = setTimeout(() => wake(), Math.min(interval, remaining));
        timer.unref();
        wake = () => {
          clearTimeout(timer);
          wake = null;
          resolve();
        };
      });
    }
  } finally {
    for (const watcher of watchers) watcher.close();
    signal?.removeEventListener('abort', onAbort);
  }
}

export function getActiveJobsSnapshotAsync(options) {
  return retryFileOperation(() => getActiveJobsSnapshot(options));
}

/**
 * 跨进程安全取消：
 * - all === true 与具体定位符严格互斥；多个具体定位符按 AND 交集校验必须指向同一任务。
 * - 若任务属于当前进程，直接调用其单入口 terminate() 并等待退出确认；
 * - 若任务属于兄弟 MCP 进程，经带鉴权 token 的本机命名管道请求原 owner 终止并等待退出确认（绝不盲杀未核实旧 PID）。
 */
export async function cancelActiveJobs({ jobId, sessionId, pid, all = false } = {}) {
  const hasSpecific = Boolean(jobId || sessionId || pid !== undefined);
  if (all && hasSpecific) {
    throw new Error('Parameter "all: true" cannot be combined with specific locators (job_id, session_id, pid).');
  }
  if (!all && !hasSpecific) {
    throw new Error('Specify at least one of job_id, session_id, pid, or set all: true.');
  }

  const shards = await retryFileOperation(readAllJobShards);
  const targets = [];

  for (const s of shards) {
    const ownerAlive = isProcessAlive(s.ownerPid);
    const childAlive = s.pid ? isProcessAlive(s.pid) : false;
    if (!ownerAlive && !childAlive) {
      try {
        fs.unlinkSync(s._shardPath);
      } catch {}
      continue;
    }

    if (all) {
      targets.push(s);
      continue;
    }

    // 多个精确定位符必须同时满足同一条记录（AND 语义，严禁 OR 误伤）
    if (jobId && s.jobId !== jobId) continue;
    if (sessionId && s.sessionId !== sessionId) continue;
    if (pid !== undefined && Number(s.pid) !== Number(pid)) continue;
    targets.push(s);
  }

  const results = [];
  for (const t of targets) {
    const local = localJobs.get(t.jobId);
    if (local) {
      const r = await local.terminate('Cancelled via cancel_codex tool', { cancelledByTool: true });
      results.push({ jobId: t.jobId, ownerPid: t.ownerPid, pid: t.pid, sessionId: t.sessionId, ...r });
      continue;
    }

    if (isProcessAlive(t.ownerPid) && t.pipePath === makeControlEndpoint(t.jobId) && t.ownerToken) {
      let ipcRes = await sendIpcCancel(t.pipePath, t.ownerToken, 10000);
      if (!ipcRes.ok && (ipcRes.code || ipcRes.error === 'IPC owner closed before confirmation') &&
          (await getActiveJobsSnapshotAsync({ jobId: t.jobId })).completedJob) {
        ipcRes = { ok: true, alreadyExited: true, exitConfirmed: true };
      }
      results.push({
        jobId: t.jobId,
        ownerPid: t.ownerPid,
        pid: t.pid,
        sessionId: t.sessionId,
        via: 'ipc',
        ...ipcRes,
      });
      continue;
    }

    // owner 进程已失联时绝不按映像名盲杀 PID（防止误伤复用该 PID 的桌面端或其他 codex.exe 会话）
    results.push({
      jobId: t.jobId,
      ownerPid: t.ownerPid,
      pid: t.pid,
      sessionId: t.sessionId,
      via: 'orphaned_owner_unreachable',
      ok: false,
      exitConfirmed: false,
      error: 'Owner MCP process is unreachable; refusing unverified PID termination to prevent PID-reuse collateral damage.',
    });
  }

  return results;
}

export async function killAllLocalJobs() {
  const jobs = [...localJobs.values()];
  const exits = await Promise.allSettled(jobs.map(async (job) => {
    const result = await job.terminate('MCP server shutting down', { cancelledByTool: true });
    if (result.exitConfirmed || job.finishing) await job.finished;
    if (!result.exitConfirmed) throw new Error(`[${job.jobId}] Shutdown: process exit not confirmed`);
  }));
  const failures = exits.filter((r) => r.status === 'rejected');
  if (failures.length) throw new Error(failures.map((r) => r.reason.message).join('\n'));
}

export function validateDirectory(dirPath, { required = false } = {}) {
  if (!dirPath) {
    if (required) throw new Error('Missing required directory path `cwd`.');
    return undefined;
  }
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Directory does not exist: ${resolved}`);
  }
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error(`Path is not a directory: ${resolved}`);
  }
  return resolved;
}

/**
 * 严格单次输入路径解析：在 MCP 服务中禁止把相对路径隐式解析到宿主安装目录 process.cwd()；
 * 若传入相对路径，必须同时提供合法 cwd，统一相对 cwd 解析一次并验证存在性。
 */
export function resolveInputPathList(rawPaths, workDir, label = 'paths') {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) return [];
  return rawPaths.map((p) => resolveSingleInputPath(p, workDir, label, { mustExist: true }));
}

export function resolveSingleInputPath(rawPath, workDir, label, { mustExist = true } = {}) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error(`Invalid empty path in "${label}".`);
  }
  if (!path.isAbsolute(rawPath) && !workDir) {
    throw new Error(`Relative path "${rawPath}" in "${label}" requires an explicit \`cwd\` parameter.`);
  }
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(workDir, rawPath);
  if (mustExist && !fs.existsSync(resolved)) {
    throw new Error(`File or path in "${label}" does not exist: ${resolved}`);
  }
  return resolved;
}

function isPathInsideRealRoot(targetReal, rootReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 安全读取受控的 `prompt_file`（仅允许位于目标工作区 `workDir` 内，或位于 Antigravity 会话 `brain/<uuid>/scratch/` 目录下的普通文本文件，
 * 通过 realpathSync 阻断符号链接逃逸，彻底杜绝借 prompt_file 越权读取本机私钥或 mcp_config.json）。
 */
export function readAuthorizedPromptFile(rawFilePath, workDir) {
  const resolved = resolveSingleInputPath(rawFilePath, workDir, 'prompt_file', { mustExist: true });
  const lstat = fs.lstatSync(resolved);
  if (!lstat.isFile()) {
    throw new Error(`prompt_file must be a regular file: ${resolved}`);
  }
  if (lstat.size > MAX_PROMPT_FILE_BYTES) {
    throw new Error(`prompt_file exceeds maximum size (${MAX_PROMPT_FILE_BYTES} bytes): ${resolved}`);
  }

  const realTarget = fs.realpathSync(resolved);
  const realTargetNorm = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;

  let authorized = false;
  if (workDir) {
    const realWork = fs.realpathSync(workDir);
    const realWorkNorm = process.platform === 'win32' ? realWork.toLowerCase() : realWork;
    if (isPathInsideRealRoot(realTargetNorm, realWorkNorm)) {
      authorized = true;
    }
  }

  // 仅允许位于当前用户真实 Antigravity brain/<uuid>/scratch 目录（或单测显式注入的 CODEX_BRIDGE_SCRATCH_ROOT）
  if (!authorized) {
    const candidateBrainRoots = [];
    if (process.env.CODEX_BRIDGE_SCRATCH_ROOT && fs.existsSync(process.env.CODEX_BRIDGE_SCRATCH_ROOT)) {
      candidateBrainRoots.push(fs.realpathSync(process.env.CODEX_BRIDGE_SCRATCH_ROOT));
    }
    const defaultBrainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
    if (fs.existsSync(defaultBrainDir)) {
      candidateBrainRoots.push(fs.realpathSync(defaultBrainDir));
    }
    for (const brainRoot of candidateBrainRoots) {
      const brainNorm = process.platform === 'win32' ? brainRoot.toLowerCase() : brainRoot;
      if (isPathInsideRealRoot(realTargetNorm, brainNorm)) {
        const relFromBrain = path.relative(brainRoot, realTarget);
        if (/^[0-9a-f-]{36}[\\/]scratch[\\/][^\\/]+$/i.test(relFromBrain)) {
          authorized = true;
          break;
        }
      }
    }
  }

  if (!authorized) {
    throw new Error(
      `Security policy rejected prompt_file outside target \`cwd\` or conversation \`scratch/\` directory: ${resolved}`
    );
  }

  const buf = fs.readFileSync(realTarget);
  if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
    throw new Error(`prompt_file appears to be a binary file: ${resolved}`);
  }
  return buf.toString('utf8');
}

export async function isGitRepositoryAsync(dirPath) {
  if (!dirPath) return false;
  const res = await spawnAsync(
    'git',
    ['-c', 'core.fsmonitor=false', '--no-optional-locks', '-C', dirPath, 'rev-parse', '--is-inside-work-tree'],
    {
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      timeoutMs: 4000,
    }
  );
  return res.ok && res.stdout.trim() === 'true';
}

export async function captureGitBaselineAsync(dirPath) {
  if (!(await isGitRepositoryAsync(dirPath))) return null;
  const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  const [headRes, statusRes, wtRes] = await Promise.all([
    spawnAsync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', '-C', dirPath, 'rev-parse', '--verify', 'HEAD^{commit}'], {
      env: gitEnv,
      timeoutMs: 4000,
    }),
    spawnAsync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', '-C', dirPath, 'status', '--porcelain'], {
      env: gitEnv,
      timeoutMs: 5000,
    }),
    spawnAsync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', '-C', dirPath, 'worktree', 'list', '--porcelain'], {
      env: gitEnv,
      timeoutMs: 4000,
    }),
  ]);

  const worktrees = new Map();
  if (wtRes.ok) {
    let curPath = null;
    for (const line of wtRes.stdout.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        curPath = path.resolve(line.slice('worktree '.length).trim());
        worktrees.set(curPath, null);
      } else if (line.startsWith('HEAD ') && curPath) {
        worktrees.set(curPath, line.slice('HEAD '.length).trim());
      }
    }
  }

  return {
    head: headRes.ok ? headRes.stdout.trim() : null,
    dirtyCount: statusRes.ok ? statusRes.stdout.split(/\r?\n/).filter(Boolean).length : null,
    worktrees,
  };
}

function assertSafeGitRefInput(refValue, fieldName) {
  if (typeof refValue !== 'string' || refValue.trim().length === 0) {
    throw new Error(`Parameter "${fieldName}" must be a non-empty Git revision string.`);
  }
  const s = refValue.trim();
  if (s.startsWith('-')) {
    throw new Error(`Security violation: Git revision "${fieldName}" must not start with "-" (got "${s}").`);
  }
  if (/[\0\r\n]/.test(s)) {
    throw new Error(`Invalid control characters in "${fieldName}".`);
  }
  return s;
}

/**
 * 异步、零写锁、防选项注入的 Git 审查上下文提取器（根治 P0-1 / P1-3 / P2-5）：
 * - 强制 uncommitted / base / commit 互斥；
 * - 拒绝一切前导 `-` 参数，先通过 `git rev-parse --verify --end-of-options <ref>^{commit}` 解析出纯十六进制 OID；
 * - 全程启用 `--no-optional-locks`、`GIT_OPTIONAL_LOCKS=0`、`--no-ext-diff`、`--no-textconv`；
 * - uncommitted 完整覆盖无初始提交空仓（unborn HEAD）并枚举读取未跟踪普通文本文件，精确标注跳过项与截断状态。
 */
export async function collectGitReviewContextAsync(cwd, { uncommitted = false, base, commit } = {}, maxChars = 60000) {
  const selectorCount = [Boolean(uncommitted), Boolean(base), Boolean(commit)].filter(Boolean).length;
  if (selectorCount > 1) {
    return {
      ok: false,
      error: 'Review selectors `uncommitted`, `base`, and `commit` are mutually exclusive; specify at most one.',
    };
  }
  if (selectorCount === 0) {
    return { ok: true, text: '' };
  }

  const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  const runGit = (gitArgs, maxBytes = 8 * 1024 * 1024) =>
    spawnAsync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', '-C', cwd, ...gitArgs], {
      env: gitEnv,
      timeoutMs: 10000,
      maxStdoutBytes: maxBytes,
    });

  const resolveCommitOid = async (rawRef, fieldName) => {
    const safeRef = assertSafeGitRefInput(rawRef, fieldName);
    const res = await runGit(['rev-parse', '--verify', '--end-of-options', `${safeRef}^{commit}`], 4096);
    const oid = res.stdout.trim();
    if (!res.ok || !/^[0-9a-f]{40,64}$/i.test(oid)) {
      throw new Error(`Invalid or unresolvable Git ${fieldName} "${safeRef}": ${(res.stderr || 'not a valid commit').trim()}`);
    }
    return oid;
  };

  let header = '';
  let body = '';
  let truncated = false;

  try {
    if (commit) {
      const oid = await resolveCommitOid(commit, 'commit');
      header = `Git Commit Review Target: ${oid}`;
      const showRes = await runGit(['show', '--no-ext-diff', '--no-textconv', '--stat', '--patch', oid, '--']);
      if (!showRes.ok && !showRes.overflowed) {
        return { ok: false, error: `git show failed: ${showRes.stderr.trim()}` };
      }
      body = showRes.stdout;
      if (showRes.overflowed) truncated = true;
    } else if (base) {
      const baseOid = await resolveCommitOid(base, 'base');
      const headOid = await resolveCommitOid('HEAD', 'HEAD');
      header = `Git Base Branch Diff Target: ${baseOid.slice(0, 12)}...${headOid.slice(0, 12)}`;
      const statRes = await runGit(['diff', '--no-ext-diff', '--no-textconv', '--stat', `${baseOid}...${headOid}`, '--']);
      const diffRes = await runGit(['diff', '--no-ext-diff', '--no-textconv', `${baseOid}...${headOid}`, '--']);
      if (!statRes.ok || (!diffRes.ok && !diffRes.overflowed)) {
        return { ok: false, error: `git diff failed: ${(statRes.stderr || diffRes.stderr).trim()}` };
      }
      body = `${statRes.stdout.trim()}\n\n${diffRes.stdout}`;
      if (diffRes.overflowed) truncated = true;
    } else if (uncommitted) {
      header = 'Git Uncommitted Working Tree Review Target';
      const headCheck = await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], 4096);
      const hasHead = headCheck.ok && /^[0-9a-f]{40,64}$/i.test(headCheck.stdout.trim());

      const statusRes = await runGit(['status', '--short', '--untracked-files=all']);
      if (!statusRes.ok) {
        return { ok: false, error: `git status failed: ${statusRes.stderr.trim()}` };
      }

      // 无论是否有 HEAD，均分别提取已暂存（staged）与未暂存（unstaged）差异，防止“先暂存再在工作树撤回”导致净差异为空漏审
      const cachedArgs = hasHead
        ? ['diff', '--no-ext-diff', '--no-textconv', '--cached', headCheck.stdout.trim(), '--']
        : ['diff', '--no-ext-diff', '--no-textconv', '--cached', '--'];
      const cachedRes = await runGit(cachedArgs);
      const wtRes = await runGit(['diff', '--no-ext-diff', '--no-textconv', '--']);
      if ((!cachedRes.ok && !cachedRes.overflowed) || (!wtRes.ok && !wtRes.overflowed)) {
        return { ok: false, error: `git diff failed: ${(cachedRes.stderr || wtRes.stderr).trim()}` };
      }
      const trackedDiff = [
        `#### Staged Diff\n${cachedRes.stdout.trim() || '(none)'}`,
        `#### Unstaged Diff\n${wtRes.stdout.trim() || '(none)'}`,
      ].join('\n\n');
      if (cachedRes.overflowed || wtRes.overflowed) truncated = true;

      // 枚举全部未跟踪文件并在安全预算内附上普通文本内容
      const untrackedRes = await runGit(['ls-files', '--others', '--exclude-standard', '-z'], 2 * 1024 * 1024);
      if (!untrackedRes.ok) {
        return { ok: false, error: `git ls-files failed: ${untrackedRes.stderr.trim()}` };
      }

      const untrackedRelPaths = untrackedRes.stdout.split('\0').filter(Boolean);
      const realWorkRoot = fs.realpathSync(cwd);
      const realWorkNorm = process.platform === 'win32' ? realWorkRoot.toLowerCase() : realWorkRoot;
      const untrackedSections = [];
      const omittedNotes = [];
      let usedUntrackedChars = 0;
      const untrackedBudget = Math.min(maxChars, Math.max(8192, Math.floor(maxChars * 0.45)));
      const appendEntry = (sections, text) => {
        const remaining = untrackedBudget - usedUntrackedChars;
        if (text.length > remaining) truncated = true;
        sections.push(text.slice(0, remaining));
        usedUntrackedChars += Math.min(text.length, remaining) + 2;
      };

      for (const relPath of untrackedRelPaths) {
        if (usedUntrackedChars >= untrackedBudget) {
          truncated = true;
          break;
        }
        const fullPath = path.resolve(cwd, relPath);
        try {
          const lst = fs.lstatSync(fullPath);
          if (lst.isSymbolicLink()) {
            appendEntry(omittedNotes, `- \`${relPath}\`: skipped (symlink)`);
            continue;
          }
          if (!lst.isFile()) {
            appendEntry(omittedNotes, `- \`${relPath}\`: skipped (non-regular file)`);
            continue;
          }
          const realFile = fs.realpathSync(fullPath);
          const realFileNorm = process.platform === 'win32' ? realFile.toLowerCase() : realFile;
          if (!isPathInsideRealRoot(realFileNorm, realWorkNorm)) {
            appendEntry(omittedNotes, `- \`${relPath}\`: skipped (outside repository root)`);
            continue;
          }
          if (lst.size > 65536 || usedUntrackedChars + lst.size > untrackedBudget) {
            appendEntry(omittedNotes, `- \`${relPath}\` (${lst.size} bytes): omitted from inline patch (size/budget limit; inspect file in cwd)`);
            truncated = true;
            continue;
          }
          const buf = Buffer.allocUnsafe(lst.size + 1);
          const fd = fs.openSync(realFile, 'r');
          let size = 0;
          try {
            while (size < buf.length) {
              const n = fs.readSync(fd, buf, size, buf.length - size, null);
              if (!n) break;
              size += n;
            }
          } finally {
            fs.closeSync(fd);
          }
          if (size > lst.size) {
            appendEntry(omittedNotes, `- \`${relPath}\`: omitted (file grew during review)`);
            truncated = true;
            continue;
          }
          const rawBuf = buf.subarray(0, size);
          if (rawBuf.includes(0) || !isUtf8(rawBuf)) {
            appendEntry(omittedNotes, `- \`${relPath}\` (${size} bytes): skipped (binary file)`);
            continue;
          }
          const textContent = rawBuf.toString('utf8');
          appendEntry(untrackedSections, `#### Untracked File: \`${relPath}\`\n\`\`\`\n${textContent}\n\`\`\``);
        } catch (err) {
          appendEntry(omittedNotes, `- \`${relPath}\`: read failed (${err.message})`);
          truncated = true;
        }
      }

      body = [
        `### git status --short\n\`\`\`\n${statusRes.stdout.trim() || '(clean)'}\n\`\`\``,
        `### Tracked Diff\n\`\`\`diff\n${trackedDiff.trim() || '(no tracked diff)'}\n\`\`\``,
        untrackedSections.length > 0 ? `### Untracked Text Files (${untrackedSections.length})\n${untrackedSections.join('\n\n')}` : '',
        omittedNotes.length > 0 ? `### Omitted / Skipped Untracked Entries\n${omittedNotes.join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }

  if (body.length > maxChars) {
    body = `${body.slice(0, maxChars)}\n\n... [Review diff output truncated at ${maxChars} chars; inspect remaining files directly inside ${cwd}]`;
    truncated = true;
  }

  const coverageNote = truncated
    ? '> Coverage Status: PARTIAL (large diff/files exceeded inline budget; inspect listed files in `cwd` before concluding).'
    : '> Coverage Status: COMPLETE (all diff hunks and eligible untracked text files included inline).';

  return {
    ok: true,
    truncated,
    text: `## ${header}\n${coverageNote}\n\n${body}`,
  };
}

/**
 * 校验待恢复会话：严格要求标准 UUID，且核实落盘 rollout 存在；
 * 若调用方显式传了 workDir 则校验与原会话一致（防跨仓串单），若未传 workDir 则自动对齐原会话 session_meta.cwd。
 */
export function verifyResumableSession(sessionId, workDir, codexHome = resolveCodexHome()) {
  if (typeof sessionId !== 'string' || !UUID_REGEX.test(sessionId)) {
    throw new Error(`Invalid resume_session_id "${String(sessionId)}": must be a canonical 36-char UUID.`);
  }
  const rolloutPath = findRolloutFileBySessionId(sessionId, codexHome);
  if (!rolloutPath) {
    throw new Error(
      `Cannot resume session "${sessionId}": persisted rollout file not found under ${path.join(codexHome, 'sessions')} (ephemeral sessions cannot be resumed).`
    );
  }
  const meta = readRolloutSessionMeta(rolloutPath);
  if (!meta?.cwd || !fs.existsSync(meta.cwd)) {
    throw new Error(`Cannot verify workspace ownership for session "${sessionId}": missing or invalid session_meta.cwd.`);
  }
  const metaReal = fs.realpathSync(meta.cwd);
  if (!workDir) {
    return { rolloutPath, sessionCwd: metaReal };
  }
  const reqReal = fs.realpathSync(workDir);
  const same =
    process.platform === 'win32'
      ? metaReal.toLowerCase() === reqReal.toLowerCase()
      : metaReal === reqReal;
  if (!same) {
    throw new Error(
      `Session "${sessionId}" belongs to workspace "${meta.cwd}", refusing cross-repository resume in "${workDir}".`
    );
  }
  return { rolloutPath, sessionCwd: metaReal };
}

/**
 * 组装 Codex CLI 参数（纯函数，支持 exec 与 resume）
 */
export function buildCodexCliInvocation({
  mode, // 'exec' | 'resume'
  sandbox,
  model,
  effort,
  cwd,
  resumeSessionId,
  worktree = false,
  ephemeral = false,
  images = [],
  outputSchema,
  outputLastMessageFile,
  useJsonStream = true,
  enableUserMcps = true,
  developerInstructions = HEADLESS_BASE_DEVELOPER_INSTRUCTIONS,
  userConfig = { mcpServerNames: [] },
}) {
  const commonConfigArgs = [];

  if (model) {
    commonConfigArgs.push('-c', `model=${JSON.stringify(model)}`);
  }
  if (effort) {
    if (!SUPPORTED_EFFORTS.includes(effort)) {
      throw new Error(`Unsupported effort "${effort}". Valid values: ${SUPPORTED_EFFORTS.join(', ')}`);
    }
    commonConfigArgs.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
  }

  if (sandbox) {
    commonConfigArgs.push('-c', `sandbox_mode=${JSON.stringify(sandbox)}`);
  }
  commonConfigArgs.push(
    '-c',
    'approval_policy="never"',
    '-c',
    'service_tier="default"',
    '-c',
    'notify=[]'
  );

  if (developerInstructions) {
    commonConfigArgs.push('-c', `developer_instructions=${JSON.stringify(developerInstructions)}`);
  }

  if (!enableUserMcps && Array.isArray(userConfig.mcpServerNames)) {
    for (const srv of userConfig.mcpServerNames) {
      const key = /^[A-Za-z0-9_-]+$/.test(srv) ? srv : JSON.stringify(srv);
      commonConfigArgs.push('-c', `mcp_servers.${key}.enabled=false`);
    }
  }

  if (mode === 'resume') {
    if (!resumeSessionId || !UUID_REGEX.test(resumeSessionId)) {
      throw new Error('resume mode requires a valid UUID `resumeSessionId`.');
    }
    // 不传 --all，保留原厂基于工作目录的归属约束
    const args = ['exec', 'resume', ...commonConfigArgs, '--skip-git-repo-check'];
    if (worktree) args.push('--worktree');
    if (ephemeral) args.push('--ephemeral');
    for (const img of images || []) {
      args.push('-i', img);
    }
    if (outputSchema) args.push('--output-schema', outputSchema);
    if (useJsonStream) args.push('--json');
    if (outputLastMessageFile) args.push('-o', outputLastMessageFile);
    args.push(resumeSessionId, '-');
    return { args, passStdin: true };
  }

  const args = ['exec', ...commonConfigArgs, '--color', 'never', '--skip-git-repo-check'];
  if (cwd) args.push('-C', cwd);
  if (worktree) args.push('--worktree');
  if (ephemeral) args.push('--ephemeral');
  for (const img of images || []) {
    args.push('-i', img);
  }
  if (outputSchema) args.push('--output-schema', outputSchema);
  if (useJsonStream) args.push('--json');
  if (outputLastMessageFile) args.push('-o', outputLastMessageFile);
  args.push('-');
  return { args, passStdin: true };
}

/**
 * 启动并监管单次 Codex CLI 任务
 */
export async function runCodexTask({
  toolName,
  mode = 'exec',
  prompt = '',
  promptFile,
  paths = [],
  images = [],
  cwd,
  requireCwd = false,
  resumeSessionId,
  worktree = false,
  ephemeral = false,
  outputSchema,
  sandbox,
  readOnlyIntent = false,
  model,
  effort,
  enableUserMcps = true,
  extraDeveloperInstructions = '',
  timeoutMinutes = 0,
  asyncDetach = false,
  requestId,
  signal,
  reportProgress,
  binaryOverride,
}) {
  await cleanOrphanTmpFiles();

  let codexBin;
  let codexHome;
  let workDir;
  let normalizedPaths;
  let normalizedImages;
  let resolvedSchema;
  let promptFileContent = '';
  let userConfig;

  try {
    codexHome = resolveCodexHome();
    codexBin = binaryOverride || resolveCodexBinary();
    if (!codexBin) {
      return {
        isError: true,
        text: '❌ 未找到 Codex CLI 可执行文件，请检查 `mcp_config.json` 中的 `CODEX_CLI_PATH` 配置或确认已安装 Codex 客户端/CLI。',
      };
    }
    workDir = validateDirectory(cwd, { required: requireCwd });
    if (mode === 'resume') {
      const verified = verifyResumableSession(resumeSessionId, workDir, codexHome);
      if (!workDir && verified?.sessionCwd) {
        workDir = verified.sessionCwd;
      }
    }
    normalizedPaths = resolveInputPathList(paths, workDir, 'paths');
    normalizedImages = resolveInputPathList(images, workDir, 'images');
    resolvedSchema = outputSchema ? resolveSingleInputPath(outputSchema, workDir, 'output_schema', { mustExist: true }) : undefined;
    if (promptFile) {
      promptFileContent = readAuthorizedPromptFile(promptFile, workDir);
    }
    userConfig = readUserCodexConfig(codexHome);
  } catch (err) {
    return { isError: true, text: `❌ ${err.message}` };
  }

  const combinedPrompt = [promptFileContent, prompt].filter((s) => typeof s === 'string' && s.trim().length > 0).join('\n\n');
  if (!combinedPrompt) {
    return { isError: true, text: '❌ Missing task instructions: provide non-empty `prompt` or `prompt_file`.' };
  }

  const contextBlock = normalizedPaths.length
    ? `Context files/directories to inspect:\n${normalizedPaths.map((p) => `- ${p}`).join('\n')}`
    : '';
  const fullStdinPrompt = [contextBlock, combinedPrompt].filter(Boolean).join('\n\n');

  const requestedModelLabel = model
    ? `${model} (requested)`
    : `${userConfig.defaultModel || 'unspecified'} (config.toml default)`;
  const requestedEffortLabel = effort
    ? `${effort} (requested)`
    : `${userConfig.defaultEffort || 'unspecified'} (config.toml default)`;

  const effectiveSandbox = resolveEffectiveSandbox(sandbox);
  const devInstructionsParts = [HEADLESS_BASE_DEVELOPER_INSTRUCTIONS];
  if (readOnlyIntent || effectiveSandbox === 'read-only') devInstructionsParts.push(STRICT_READONLY_GUARDRAIL_INSTRUCTIONS);
  if (extraDeveloperInstructions) devInstructionsParts.push(extraDeveloperInstructions);

  ensureRuntimeDirs();
  const tempMsgFile = path.join(
    getTmpOutputDir(),
    `codex-last-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`
  );

  let invocation;
  let spawnTarget;
  try {
    invocation = buildCodexCliInvocation({
      mode,
      sandbox: effectiveSandbox,
      model,
      effort,
      cwd: workDir,
      resumeSessionId,
      worktree: Boolean(worktree),
      ephemeral: Boolean(ephemeral),
      images: normalizedImages,
      outputSchema: resolvedSchema,
      outputLastMessageFile: tempMsgFile,
      useJsonStream: true,
      enableUserMcps: enableUserMcps !== false,
      developerInstructions: devInstructionsParts.join('\n\n'),
      userConfig,
    });
    spawnTarget = prepareSpawnTarget(codexBin, invocation.args);
  } catch (err) {
    return { isError: true, text: `❌ ${err.message}` };
  }

  // 针对写意图任务记录派单前 Git 基线（用于核查越界提交及捕获新生成的 --worktree 路径）
  const preGit = !readOnlyIntent && effectiveSandbox !== 'read-only' && workDir ? await captureGitBaselineAsync(workDir) : null;

  // 默认取消硬性时间上限（timeoutMinutes <= 0 或未传时不设超时定时器，完全交由上层心跳巡检把握）
  const hasExplicitTimeout = Number.isFinite(Number(timeoutMinutes)) && Number(timeoutMinutes) > 0;
  const clampedMinutes = hasExplicitTimeout ? Number(timeoutMinutes) : null;
  const timeoutMs = hasExplicitTimeout ? Math.round(clampedMinutes * 60 * 1000) : 0;

  const jobId = `job-${Date.now().toString(36)}-${crypto.randomUUID()}`;
  const ownerToken = crypto.randomBytes(16).toString('hex');
  const pipePath = makeControlEndpoint(jobId);

  if (signal?.aborted) {
    return { isError: true, text: '⚠️ 任务在启动前已被取消。' };
  }

  let resolveExitConfirm;
  const exitConfirmPromise = new Promise((r) => {
    resolveExitConfirm = r;
  });

  const jobEntry = {
    jobId,
    ownerToken,
    pipePath,
    requestId,
    tool: toolName,
    pid: null,
    sessionId: resumeSessionId || null,
    persisted: !ephemeral,
    cwd: workDir || process.cwd(),
    model: requestedModelLabel,
    effort: requestedEffortLabel,
    startedAt: new Date().toISOString(),
    startedMillis: Date.now(),
    lastActivityAt: new Date().toISOString(),
    state: 'spawning',
    lastEvent: 'spawning',
    rolloutPath: null,
    cancelledByTool: false,
    terminateReason: null,
    controlServer: null,
    terminate: null,
  };

  let childExited = false;
  let terminatePromise = null;
  let resolveFinished;
  jobEntry.finished = new Promise((resolve) => { resolveFinished = resolve; });

  jobEntry.terminate = (reason, { cancelledByTool = false, timedOutFlag = false } = {}) => {
    if (terminatePromise) return terminatePromise;
    if (childExited) return exitConfirmPromise.then((drained) => ({
      ok: drained, alreadyExited: true, exitConfirmed: drained,
    }));
    if (cancelledByTool) jobEntry.cancelledByTool = true;
    if (timedOutFlag) jobEntry.timedOut = true;
    if (!jobEntry.terminateReason) jobEntry.terminateReason = reason;
    jobEntry.state = 'cancelling';
    jobEntry.lastEvent = reason;
    if (jobEntry.pid) writeJobShardFile(jobEntry);

    terminatePromise = (async () => {
      const targetPid = jobEntry.pid;
      let killRes = { ok: true };
      if (!childExited && targetPid) {
        killRes = await killProcessTreeAsync(targetPid, { processGroup: process.platform !== 'win32' });
      }
      let exitTimer;
      let exitedInTime;
      try {
        exitedInTime = await Promise.race([
          exitConfirmPromise,
          new Promise((r) => { exitTimer = setTimeout(() => r(false), 4500); }),
        ]);
      } finally {
        clearTimeout(exitTimer);
      }
      const confirmed = Boolean(killRes.ok && exitedInTime);
      return {
        ok: confirmed,
        exitConfirmed: confirmed,
        ...(!confirmed && { error: killRes.stderr || killRes.error || 'Process tree exit not confirmed' }),
      };
    })();

    return terminatePromise;
  };

  const onExternalAbort = () => {
    jobEntry.terminate('Cancelled by MCP client notification', { cancelledByTool: true });
  };
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  localJobs.set(jobId, jobEntry);
  try {
    jobEntry.controlServer = await startJobControlServer(jobEntry);
  } catch (err) {
    localJobs.delete(jobId);
    signal?.removeEventListener('abort', onExternalAbort);
    resolveExitConfirm(true);
    resolveFinished();
    return { isError: true, text: `Control endpoint setup failed: ${err.message}` };
  }

  let resolveImmediateStart = null;
  const immediateStartPromise = asyncDetach
    ? new Promise((r) => {
        resolveImmediateStart = r;
      })
    : null;

  const completionPromise = new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let stdoutRemainder = '';
    let stderrTail = '';
    let lastAgentMessage = '';
    let usageStats = null;
    let streamLimitExceeded = false;

    // 防止在等待 IPC 监听启动期间收到取消/关机信号后仍继续启动子进程
    if (signal?.aborted || jobEntry.cancelledByTool || jobEntry.state === 'cancelling') {
      childExited = true;
      resolveExitConfirm(true);
      finalize({ exitCode: -1 });
      return;
    }

    let child;
    try {
      child = spawn(spawnTarget.command, spawnTarget.args, {
        cwd: workDir || process.cwd(),
        env: { ...process.env, CODEX_HOME: codexHome },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      childExited = true;
      resolveExitConfirm(true);
      finalize({ exitCode: -1, spawnError: err });
      return;
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    jobEntry.pid = child.pid ?? null;
    jobEntry.state = 'running';
    jobEntry.lastEvent = 'started';
    const registration = writeJobShardFile(jobEntry);
    reportProgress?.(`[${jobId}] Codex process spawned (pid=${jobEntry.pid ?? 'n/a'})`);

    if (asyncDetach && resolveImmediateStart) {
      // 后台分离模式下，启动 RPC 即将结束返回，解绑单次请求 signal（后续由 cancel_codex 或服务关机接管）
      registration.then(() => {
        if (signal) signal.removeEventListener('abort', onExternalAbort);
        resolveImmediateStart({
          isError: false,
          text: [
            `🚀 Codex 后台任务已启动（无硬性超时限制，由主代理心跳巡检掌控）`,
            `- job_id: \`${jobId}\``,
            `- pid: \`${jobEntry.pid ?? 'n/a'}\``,
            `- tool: \`${toolName}\``,
            `- cwd: \`${jobEntry.cwd}\``,
            `- model/effort: \`${requestedModelLabel}\` / \`${requestedEffortLabel}\``,
            `- timeout: \`${hasExplicitTimeout ? `${clampedMinutes}m` : 'unlimited (heartbeat-managed)'}\``,
            '',
            `请调用 \`status_codex({ "job_id": "${jobId}", "wait": true, "wait_timeout_seconds": 240 })\` 阻塞静候或启发式抽检 \`recentRolloutEvents\`（严禁挂载 \`schedule\` 定时轮询；耗时可预估设保底超时排查偏移/过度工作，长程任务可按如 \`240 -> 840 -> 1440\` 秒递增抽检）；完工将直接返回 \`status: "completed"\` 及完整输出，跑偏或越界加戏时调 \`cancel_codex({ "job_id": "${jobId}" })\` 终止进程树。`,
          ].join('\n'),
        });
      }, (err) => {
        jobEntry.terminate('Active job registration failed', { cancelledByTool: true });
        resolveImmediateStart({ isError: true, text: `[${jobId}] Active job registration failed: ${err.message}` });
      });
    }

    if (hasExplicitTimeout && timeoutMs > 0) {
      timer = setTimeout(() => {
        jobEntry.terminate(`Timed out after ${clampedMinutes}m`, { timedOutFlag: true }).then((res) => {
          if (!res.exitConfirmed) {
            finalize({ exitCode: -1, unconfirmedKill: true });
          }
        });
      }, timeoutMs);
      timer.unref?.();
    }

    function appendStderrTail(str) {
      stderrTail += str;
      if (stderrTail.length > MAX_STDERR_TAIL_CHARS) {
        stderrTail = stderrTail.slice(-MAX_STDERR_TAIL_CHARS);
      }
    }

    function handleJsonEventLine(line) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      try {
        const evt = JSON.parse(trimmed);
        jobEntry.lastActivityAt = new Date().toISOString();
        if (evt.type === 'thread.started' && evt.thread_id) {
          jobEntry.sessionId = evt.thread_id;
          jobEntry.lastEvent = `thread.started (${evt.thread_id})`;
          if (!ephemeral && !jobEntry.rolloutPath) {
            jobEntry.rolloutPath = findRolloutFileBySessionId(evt.thread_id, codexHome);
          }
          writeJobShardFile(jobEntry);
          reportProgress?.(`[${jobId}] session=${evt.thread_id} (${ephemeral ? 'ephemeral' : 'persisted'})`);
        } else if (evt.type === 'item.started' && evt.item?.type === 'command_execution') {
          jobEntry.lastEvent = 'command_execution';
          writeJobShardFile(jobEntry);
          reportProgress?.(`[${jobId}] executing command`);
        } else if (evt.type === 'item.completed' && evt.item?.type === 'agent_message' && typeof evt.item.text === 'string') {
          lastAgentMessage = evt.item.text.slice(0, MAX_FINAL_OUTPUT_CHARS);
          jobEntry.lastEvent = 'agent_message';
          reportProgress?.(`[${jobId}] agent message generated`);
        } else if (evt.type === 'turn.completed' && evt.usage) {
          usageStats = evt.usage;
          jobEntry.lastEvent = 'turn.completed';
        }
      } catch {
        // 忽略非 JSON 行
      }
    }

    child.stdout.on('data', (str) => {
      if (streamLimitExceeded) return;
      let idx = 0;
      while (idx < str.length) {
        const nl = str.indexOf('\n', idx);
        if (nl === -1) {
          const rest = str.slice(idx);
          if (stdoutRemainder.length + rest.length > MAX_JSONL_LINE_CHARS) {
            streamLimitExceeded = true;
            stdoutRemainder = '';
            jobEntry.terminate('Aborted: single JSONL line exceeded 2M char limit');
            return;
          }
          stdoutRemainder += rest;
          break;
        }
        const piece = str.slice(idx, nl);
        idx = nl + 1;
        if (stdoutRemainder.length + piece.length > MAX_JSONL_LINE_CHARS) {
          streamLimitExceeded = true;
          stdoutRemainder = '';
          jobEntry.terminate('Aborted: single JSONL line exceeded 2M char limit');
          return;
        }
        const fullLine = stdoutRemainder + piece;
        stdoutRemainder = '';
        handleJsonEventLine(fullLine);
      }
    });

    child.stderr.on('data', (str) => {
      appendStderrTail(str);
    });

    child.on('error', (err) => {
      childExited = true;
      jobEntry.pid = null;
      resolveExitConfirm(true);
      finalize({ exitCode: -1, spawnError: err });
    });

    child.on('exit', (code) => {
      childExited = true;
      // 根进程已退出，立即清空 PID 防止后续窗口误向操作系统已回收复用的 PID 发信号
      jobEntry.pid = null;
      const drainTimer = setTimeout(() => {
        resolveExitConfirm(false);
        child.stdout?.destroy();
        child.stderr?.destroy();
        finalize({ exitCode: code ?? -1, unconfirmedKill: true });
      }, 1500);
      drainTimer.unref?.();
      child.once('close', () => {
        clearTimeout(drainTimer);
        resolveExitConfirm(true);
        finalize({ exitCode: code ?? -1 });
      });
    });

    if (invocation.passStdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(fullStdinPrompt, 'utf8');
    } else {
      child.stdin.end();
    }

    function finalize(options) {
      if (settled) return;
      settled = true;
      finish(options).finally(async () => {
        jobEntry.controlServer.destroyIdleSockets();
        await new Promise((done, reject) => jobEntry.controlServer.close((err) => err ? reject(err) : done()));
      }).then(resolve, (err) => {
        console.error(`[${jobId}] Finalization: ${err.message}`);
        resolve({ isError: true, text: `[${jobId}] Finalization failed: ${err.message}` });
      }).finally(() => {
        localJobs.delete(jobId);
        resolveFinished();
      });
    }

    async function finish({ exitCode, spawnError, unconfirmedKill = false }) {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);

      if (!streamLimitExceeded && stdoutRemainder) {
        handleJsonEventLine(stdoutRemainder);
        stdoutRemainder = '';
      }

      jobEntry.finishing = true;
      await Promise.allSettled([jobEntry.snapshotWrite]);
      if (terminatePromise && !(await terminatePromise).exitConfirmed) unconfirmedKill = true;

      let fileOutput = '';
      let tempCleanupWarning = '';
      if (tempMsgFile && fs.existsSync(tempMsgFile)) {
        try {
          const stat = fs.statSync(tempMsgFile);
          if (stat.size <= MAX_FINAL_OUTPUT_CHARS * 4) {
            fileOutput = fs.readFileSync(tempMsgFile, 'utf8').trim();
          } else {
            const fd = fs.openSync(tempMsgFile, 'r');
            try {
              const b = Buffer.alloc(MAX_FINAL_OUTPUT_CHARS);
              const n = fs.readSync(fd, b, 0, b.length, 0);
              fileOutput = `${b.subarray(0, n).toString('utf8').trim()}\n\n... [Output truncated at ${MAX_FINAL_OUTPUT_CHARS} bytes]`;
            } finally {
              fs.closeSync(fd);
            }
          }
        } catch (err) {
          tempCleanupWarning = ` (warning: failed reading temp output: ${err.message})`;
        }
        try {
          await retryFileOperation(() => unlinkIfPresent(tempMsgFile));
        } catch (err) {
          tempCleanupWarning += ` (warning: failed unlinking temp file: ${err.message})`;
        }
      }

      const postGit = preGit && workDir ? await captureGitBaselineAsync(workDir) : null;
      let createdWorktreePath = null;
      let createdWorktreeHead = null;
      if (preGit && postGit) {
        for (const [wtPath, wtHead] of postGit.worktrees.entries()) {
          if (!preGit.worktrees.has(wtPath)) {
            createdWorktreePath = wtPath;
            createdWorktreeHead = wtHead;
          }
        }
      }

      const elapsedNum = Number(((Date.now() - jobEntry.startedMillis) / 1000).toFixed(1));
      const elapsedSec = elapsedNum.toFixed(1);
      const isPersistedResumable = Boolean(
        !ephemeral && jobEntry.sessionId && findRolloutFileBySessionId(jobEntry.sessionId, codexHome)
      );
      const sessionMetaPart = jobEntry.sessionId
        ? isPersistedResumable
          ? `resumable_session_id=${jobEntry.sessionId} | persisted=true | `
          : `ephemeral_thread_id=${jobEntry.sessionId} | persisted=false | `
        : '';
      const gitMetaParts = [];
      if (preGit) {
        gitMetaParts.push(`pre_head=${preGit.head ? preGit.head.slice(0, 12) : 'unborn'}(dirty=${preGit.dirtyCount ?? '?'})`);
      }
      if (postGit) {
        gitMetaParts.push(`post_head=${postGit.head ? postGit.head.slice(0, 12) : 'unborn'}(dirty=${postGit.dirtyCount ?? '?'})`);
      }
      if (createdWorktreePath) {
        gitMetaParts.push(`worktree_path=${createdWorktreePath}(head=${createdWorktreeHead ? createdWorktreeHead.slice(0, 12) : 'n/a'})`);
      }
      const gitPart = gitMetaParts.length ? ` | ${gitMetaParts.join(' | ')}` : '';
      const tokPart = usageStats
        ? ` | tokens=${usageStats.input_tokens ?? 0}in(${usageStats.cached_input_tokens ?? 0}cached)/${usageStats.output_tokens ?? 0}out`
        : '';
      const footer = `\n\n---\n[codex-bridge] job=${jobId} | ${sessionMetaPart}model=${requestedModelLabel} | effort=${requestedEffortLabel}${gitPart}${tokPart} | elapsed=${elapsedSec}s${tempCleanupWarning}`;

      let finalResult;
      if (spawnError) {
        finalResult = { isError: true, text: `❌ 启动 Codex 失败: ${spawnError.message}${footer}` };
      } else if (streamLimitExceeded) {
        finalResult = {
          isError: true,
          text: `❌ Codex 输出单行 JSONL 超过安全上限 (${MAX_JSONL_LINE_CHARS} chars)，任务已中止回收。${footer}`,
        };
      } else if (jobEntry.cancelledByTool || (!asyncDetach && signal?.aborted)) {
        finalResult = {
          isError: true,
          text: `⚠️ Codex 任务已取消${unconfirmedKill ? '（注意：进程退出未在时限内确认）' : '并确认进程退出'}（job=${jobId}）。${footer}`,
        };
      } else if (jobEntry.timedOut) {
        finalResult = {
          isError: true,
          text: `⏱️ Codex 执行超时（>${clampedMinutes} 分钟），${unconfirmedKill ? '终止信号已发送但未确认退出' : '已终止子进程树'}。\n${stderrTail.slice(-3000)}${footer}`,
        };
      } else if (unconfirmedKill) {
        finalResult = { isError: true, text: `Codex 根进程已退出，但标准流仍被占用，无法确认后代进程退出。${footer}` };
      } else {
        const rawCandidate = (fileOutput || lastAgentMessage).trim();
        const mainBody = rawCandidate.slice(0, MAX_FINAL_OUTPUT_CHARS).trim();
        if (exitCode === 0) {
          if (resolvedSchema) {
            if (!rawCandidate) {
              finalResult = { isError: true, text: `❌ output_schema 模式下 Codex 返回空输出。${footer}` };
            } else {
              try {
                JSON.parse(rawCandidate);
                finalResult = { isError: false, text: rawCandidate };
              } catch (err) {
                finalResult = {
                  isError: true,
                  text: `❌ output_schema 输出不是合法完整 JSON (${err.message})。${footer}`,
                };
              }
            }
          } else {
            finalResult = {
              isError: false,
              text: `${mainBody || '(Codex 执行完成，无文本输出)'}${footer}`,
            };
          }
        } else {
          const diag = (stderrTail || mainBody || `Exit code ${exitCode}`).trim().slice(-4000);
          finalResult = {
            isError: true,
            text: `❌ Codex 退出码 ${exitCode}:\n${diag}${footer}`,
          };
        }
      }

      // 先落盘 completed 快照再移除 active 分片，确保主代理心跳轮询在任何时刻无空窗
      await writeCompletedJobRecord({
        jobId,
        tool: toolName,
        cwd: jobEntry.cwd,
        sessionId: jobEntry.sessionId ?? null,
        persisted: isPersistedResumable,
        model: requestedModelLabel,
        effort: requestedEffortLabel,
        startedAt: jobEntry.startedAt,
        finishedAt: new Date().toISOString(),
        finishedMillis: Date.now(),
        elapsedSeconds: elapsedNum,
        isError: finalResult.isError,
        resultText: finalResult.text,
      });

      return finalResult;
    }
  });

  if (asyncDetach && immediateStartPromise) {
    return Promise.race([immediateStartPromise, completionPromise]);
  }
  return completionPromise;
}

export async function loadCodexModelCatalog({ signal } = {}) {
  let codexBin;
  try {
    codexBin = resolveCodexBinary();
  } catch (err) {
    return { ok: false, error: err.message, models: [] };
  }
  if (!codexBin) return { ok: false, error: 'codex binary not found', models: [] };

  let target;
  try {
    target = prepareSpawnTarget(codexBin, ['debug', 'models']);
  } catch (err) {
    return { ok: false, error: err.message, models: [] };
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;
    let activePid = null;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let overflowed = false;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(val);
    };

    const onAbort = () => {
      if (activePid) killProcessTreeAsync(activePid).catch(() => {});
      finish({ ok: false, error: 'Model catalog request cancelled', models: [] });
    };
    if (signal?.aborted) {
      return finish({ ok: false, error: 'Model catalog request cancelled', models: [] });
    }

    try {
      child = spawn(target.command, target.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      return finish({ ok: false, error: err.message, models: [] });
    }

    activePid = child.pid ?? null;
    child.once('exit', () => {
      activePid = null;
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      if (activePid) killProcessTreeAsync(activePid).catch(() => {});
      finish({ ok: false, error: 'codex debug models timed out', models: [] });
    }, 8000);
    timer.unref?.();

    child.stdout.on('data', (str) => {
      const b = Buffer.byteLength(str, 'utf8');
      if (stdoutBytes + b > MAX_CATALOG_BYTES) {
        if (!overflowed) {
          overflowed = true;
          if (activePid) killProcessTreeAsync(activePid).catch(() => {});
        }
        return;
      }
      stdoutBytes += b;
      stdout += str;
    });

    child.stderr.on('data', (str) => {
      if (stderr.length < 32768) stderr += str;
    });

    child.on('error', (err) => {
      finish({ ok: false, error: err.message, models: [] });
    });

    child.on('close', (code) => {
      if (overflowed) {
        return finish({ ok: false, error: `Model catalog exceeded ${MAX_CATALOG_BYTES} bytes`, models: [] });
      }
      if (code !== 0 || !stdout) {
        return finish({ ok: false, error: stderr.trim() || `exit ${code}`, models: [] });
      }
      try {
        const parsed = JSON.parse(stdout);
        const rawList = Array.isArray(parsed.models) ? parsed.models : Array.isArray(parsed) ? parsed : [];
        const models = rawList
          .filter((m) => m.visibility !== 'hide')
          .map((m) => ({
            id: m.slug,
            displayName: m.display_name || m.slug,
            defaultEffort: m.default_reasoning_level || 'medium',
            efforts: Array.isArray(m.supported_reasoning_levels)
              ? m.supported_reasoning_levels.map((x) => (typeof x === 'object' && x?.effort ? x.effort : String(x)))
              : SUPPORTED_EFFORTS,
            description: m.description || '',
          }));
        finish({ ok: true, models });
      } catch (err) {
        finish({ ok: false, error: err.message, models: [] });
      }
    });
  });
}
