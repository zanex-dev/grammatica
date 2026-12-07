// 本地受控 Codex MCP 工具集与编排规范定义（v1.3 全权限 · 无时限心跳异步版）

import { createMcpServer } from './server.js';
import {
  SUPPORTED_EFFORTS,
  DELEGATE_GUARDRAIL_INSTRUCTIONS,
  readUserCodexConfig,
  resolveEffectiveSandbox,
  loadCodexModelCatalog,
  runCodexTask,
  getActiveJobsSnapshotAsync,
  waitForJobsCompletion,
  cancelActiveJobs,
  killAllLocalJobs,
  isGitRepositoryAsync,
  collectGitReviewContextAsync,
  validateDirectory,
  resolveInputPathList,
} from './codex-runner.js';

export const CODEX_MCP_INSTRUCTIONS = `# Codex MCP 实操协同说明

1. 权限解耦与范围边界：模型、推理档位与已启用的 [mcp_servers] 默认继承 config.toml；无头子进程的 sandbox_mode（读 CODEX_MCP_SANDBOX_MODE）、approval_policy="never" 与 service_tier="default" 由桥接层独立注入，与桌面保守默认值解耦。写操作必须严格限定在调用方授权的路径内；若使用浏览器 MCP，须约束单标签页用完即关、禁止派生并发多标签页。
2. 传参、降档与轻装：已对齐的目标直接传 prompt；超长或复用规格走 prompt_file。攻坚沿用默认高档推理，小修补/收尾主动降 effort（如 medium/high）并按需传 enable_user_mcps: false 提速。紧密增量跟进才用 resumable_session_id 续接（最多 1 次）；独立阶段或老会话已变重时开干净新会话传精炼结论。
3. 主窗口异步与启发式抽检：交互式主窗跑耗时任务传 async: true 获取 job_id，再调 status_codex({ "job_id": "...", "wait": true, "wait_timeout_seconds": ... }) 在桥内零消耗等待（严禁挂 schedule 定时轮询；打断等待不杀后台进程）。长程任务建议按 240 -> 840 -> 1440 秒递增抽检，看实质落盘进展而非表面心跳；发现跑偏、原地死磕或核心已成却越界加戏时，立即调 cancel_codex 强杀进程树止损。
4. 隔离与实证验收：脏仓库或并发改造可启用 worktree: true 并在 worktree_path 核验。只读工具表达任务意图；需机械级强只读与 Git 指纹校验时改用 scripts/readonly_audit.py。验收须基于真实 Diff 与测试退出码。`;

const EFFORT_SCHEMA = {
  type: 'string',
  enum: SUPPORTED_EFFORTS,
  description: `Optional reasoning effort override (${SUPPORTED_EFFORTS.join(' | ')}). Omit to inherit config.toml default; lower to medium/high for straightforward fixes or wrap-up steps.`,
};

const TIMEOUT_SCHEMA = {
  type: 'number',
  minimum: 0,
  description:
    'Optional explicit safety timeout in minutes. Default 0 / omitted = NO hard time limit (supervise via `status_codex` with `wait_timeout_seconds` & `cancel_codex`).',
};

const ASYNC_SCHEMA = {
  type: 'boolean',
  description:
    'Optional. Set `true` in interactive main windows to launch Codex non-blocking in the background and return `job_id` immediately. Await or inspect via `status_codex({ "job_id": "...", "wait": true, "wait_timeout_seconds": ... })` (never poll with `schedule`).',
};

const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, openWorldHint: false };

export const configureCodexTool = {
  name: 'configure_codex',
  description:
    'Read-only inspector for OpenAI Codex defaults in `config.toml` and available models/efforts from `codex debug models`. Pass per-call `model` / `effort` on individual tools when overriding defaults.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ['get', 'list'],
        description: '"get" (current config.toml defaults & headless MCP overrides) or "list" (live model catalog from `codex debug models`).',
      },
    },
    required: ['action'],
  },
  handler: async ({ action }, ctx) => {
    let cfg;
    try {
      cfg = readUserCodexConfig();
    } catch (err) {
      return { isError: true, text: `❌ 读取 config.toml 失败：${err.message}` };
    }

    const envSandbox = resolveEffectiveSandbox(undefined);
    const effectiveHeadlessSandbox = envSandbox || cfg.defaultSandbox || 'unspecified';
    const sandboxSource = envSandbox ? 'env:CODEX_MCP_SANDBOX_MODE' : 'config.toml';

    if (action === 'list') {
      const cat = await loadCodexModelCatalog({ signal: ctx?.signal });
      if (!cat.ok) {
        return { isError: true, text: `❌ 拉取模型目录失败：${cat.error}` };
      }
      const lines = cat.models.map(
        (m) => `- **${m.id}** (默认 effort: \`${m.defaultEffort}\`, 支持: ${m.efforts.join('/')})${m.description ? ` — ${m.description}` : ''}`
      );
      return [
        `📋 **无头生效配置**：model=\`${cfg.defaultModel || 'unspecified'}\`, effort=\`${cfg.defaultEffort || 'unspecified'}\`, sandbox_mode=\`${effectiveHeadlessSandbox}\` (\`${sandboxSource}\`, config.toml=\`${cfg.defaultSandbox || 'unspecified'}\`), service_tier=\`default\`, approval_policy=\`never\`, default_timeout=\`unlimited (heartbeat-managed)\``,
        `🔌 **默认继承启用的 \`[mcp_servers]\` 项**：${cfg.mcpServerNames.length ? cfg.mcpServerNames.map((s) => `\`${s}\``).join(', ') : '(无)'}（可通过单次 \`enable_user_mcps: false\` 临时关闭）`,
        '',
        '### 可用模型目录（源自 `codex debug models`）',
        ...lines,
      ].join('\n');
    }

    return JSON.stringify(
      {
        configTomlPath: cfg.configPath,
        configTomlDefaults: {
          model: cfg.defaultModel,
          effort: cfg.defaultEffort,
          sandbox_mode: cfg.defaultSandbox,
        },
        headlessOverridesApplied: {
          sandbox_mode: effectiveHeadlessSandbox,
          sandbox_source: sandboxSource,
          service_tier: 'default',
          approval_policy: 'never',
          notify: [],
          defaultTimeout: 'unlimited (0 / heartbeat-managed)',
          inheritedUserMcpServersByDefault: cfg.mcpServerNames,
          note: 'Model and reasoning effort inherit config.toml; headless sandbox_mode (via CODEX_MCP_SANDBOX_MODE), approval_policy="never", and service_tier="default" are injected independently of desktop workspace-write.',
        },
      },
      null,
      2
    );
  },
};

export const delegateCodexTool = {
  name: 'delegate_codex',
  description:
    'Hand off an authorized end-to-end execution arc—code changes, builds/tests, local/cross-drive backups, SSH host deployments/migrations, service config updates, and cascade ledger sync—to OpenAI Codex (full `config.toml` permissions & MCPs; pass `async: true` in main windows and await via `status_codex`).',
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      prompt: {
        type: 'string',
        description: 'Target outcome, authorized scope/redlines, and completion criteria (optional if `prompt_file` is provided; appended if both are given).',
      },
      prompt_file: {
        type: 'string',
        description: 'Optional absolute path (or relative to `cwd`) of a Markdown/text spec file inside `cwd` or conversation `scratch/`.',
      },
      cwd: {
        type: 'string',
        minLength: 1,
        description: 'Absolute starting workspace directory (does NOT need to be a Git repo and does not restrict authorized cross-drive or SSH operations).',
      },
      resume_session_id: {
        type: 'string',
        description: 'Optional canonical UUID (`resumable_session_id`) from a prior persisted run in the SAME `cwd`.',
      },
      worktree: {
        type: 'boolean',
        description: 'Optional. If true, runs in a new managed Git worktree (`--worktree`) and reports `worktree_path` in the footer.',
      },
      paths: { type: 'array', items: { type: 'string' }, description: 'Optional context files/folders to inspect.' },
      images: { type: 'array', items: { type: 'string' }, description: 'Optional local image paths (`-i`) to attach.' },
      output_schema: {
        type: 'string',
        description: 'Optional path to a JSON Schema file (`--output-schema`). When set, returns pure JSON without Markdown footer.',
      },
      model: { type: 'string', minLength: 1, description: 'Optional model override.' },
      effort: EFFORT_SCHEMA,
      timeout_minutes: TIMEOUT_SCHEMA,
      async: ASYNC_SCHEMA,
      enable_user_mcps: {
        type: 'boolean',
        description: 'Default true (inherits configured `[mcp_servers]` from `config.toml`; pass false to disable them for a single call).',
      },
    },
    required: ['cwd'],
  },
  handler: (args, ctx) =>
    runCodexTask({
      toolName: 'delegate_codex',
      mode: args.resume_session_id ? 'resume' : 'exec',
      prompt: args.prompt || '',
      promptFile: args.prompt_file,
      cwd: args.cwd,
      requireCwd: true,
      resumeSessionId: args.resume_session_id,
      worktree: args.worktree === true,
      ephemeral: false,
      paths: args.paths,
      images: args.images,
      outputSchema: args.output_schema,
      readOnlyIntent: false,
      model: args.model,
      effort: args.effort,
      enableUserMcps: args.enable_user_mcps !== false,
      extraDeveloperInstructions: DELEGATE_GUARDRAIL_INSTRUCTIONS,
      timeoutMinutes: args.timeout_minutes ?? 0,
      asyncDetach: args.async === true,
      requestId: ctx?.requestId,
      signal: ctx?.signal,
      reportProgress: ctx?.reportProgress,
    }),
};

export const askCodexTool = {
  name: 'ask_codex',
  description:
    'Offload read-only technical investigation—codebase/PR/release fact-finding, log & root-cause troubleshooting, cross-drive/SSH host probing, browser diagnostics, or verification checks—to OpenAI Codex (pass `persist_session: true` if follow-up is likely; pass `async: true` in main windows).',
  annotations: READ_ONLY_ANNOTATIONS,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      prompt: { type: 'string', description: 'Question, troubleshooting target, or verification request (optional if `prompt_file` is provided).' },
      prompt_file: {
        type: 'string',
        description: 'Optional spec/bundle file path inside `cwd` or conversation `scratch/` read directly into stdin.',
      },
      cwd: { type: 'string', minLength: 1, description: 'Optional starting directory (required only if relative `paths` are passed; does not restrict cross-drive/SSH inspection).' },
      paths: { type: 'array', items: { type: 'string' }, description: 'Optional file/folder paths (absolute or relative to `cwd`) to inspect.' },
      images: { type: 'array', items: { type: 'string' }, description: 'Optional image paths (`-i`).' },
      resume_session_id: { type: 'string', description: 'Optional canonical UUID from a prior persisted session.' },
      persist_session: {
        type: 'boolean',
        description: 'Default false (`ephemeral`, non-resumable) unless `resume_session_id` is passed; set true to persist for follow-up.',
      },
      output_schema: { type: 'string', description: 'Optional JSON Schema file path (`--output-schema`).' },
      model: { type: 'string', minLength: 1, description: 'Optional model override.' },
      effort: EFFORT_SCHEMA,
      timeout_minutes: TIMEOUT_SCHEMA,
      async: ASYNC_SCHEMA,
      enable_user_mcps: {
        type: 'boolean',
        description: 'Default true (inherits configured `[mcp_servers]` such as `chrome-devtools`; pass false to disable for a single call).',
      },
    },
  },
  handler: (args, ctx) => {
    const persist = args.persist_session === true || Boolean(args.resume_session_id);
    return runCodexTask({
      toolName: 'ask_codex',
      mode: args.resume_session_id ? 'resume' : 'exec',
      prompt: args.prompt || '',
      promptFile: args.prompt_file,
      cwd: args.cwd,
      resumeSessionId: args.resume_session_id,
      ephemeral: !persist,
      paths: args.paths,
      images: args.images,
      outputSchema: args.output_schema,
      readOnlyIntent: true,
      model: args.model,
      effort: args.effort,
      enableUserMcps: args.enable_user_mcps !== false,
      timeoutMinutes: args.timeout_minutes ?? 0,
      asyncDetach: args.async === true,
      requestId: ctx?.requestId,
      signal: ctx?.signal,
      reportProgress: ctx?.reportProgress,
    });
  },
};

export const reviewCodexTool = {
  name: 'review_codex',
  description:
    'Run a read-only code review in `cwd` (full `config.toml` read capabilities, no forced timeout; supports `async: true`). Pre-collects verified, lock-free Git diffs (including untracked text files for `uncommitted: true`) with strict revision validation.',
  annotations: READ_ONLY_ANNOTATIONS,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cwd: {
        type: 'string',
        minLength: 1,
        description: 'Required target Git repository or directory path.',
      },
      prompt: {
        type: 'string',
        description: 'Review focus instructions (required if none of `uncommitted`/`base`/`commit` is specified).',
      },
      prompt_file: {
        type: 'string',
        description: 'Optional review checklist/spec file inside `cwd` or conversation `scratch/`.',
      },
      uncommitted: {
        type: 'boolean',
        description: 'Review staged, unstaged, and untracked changes in `cwd` (mutually exclusive with `base` and `commit`).',
      },
      base: {
        type: 'string',
        minLength: 1,
        description: 'Review changes between `<base>...HEAD` (must be a valid revision not starting with `-`).',
      },
      commit: {
        type: 'string',
        minLength: 1,
        description: 'Review changes introduced by `<commit>` (must be a valid revision not starting with `-`).',
      },
      paths: { type: 'array', items: { type: 'string' }, description: 'Optional specific files/folders inside `cwd` to focus on.' },
      model: { type: 'string', minLength: 1, description: 'Optional model override.' },
      effort: EFFORT_SCHEMA,
      timeout_minutes: TIMEOUT_SCHEMA,
      async: ASYNC_SCHEMA,
    },
    required: ['cwd'],
  },
  handler: async (args, ctx) => {
    const uncommitted = args.uncommitted === true;
    const selectorCount = [uncommitted, Boolean(args.base), Boolean(args.commit)].filter(Boolean).length;
    if (selectorCount > 1) {
      return {
        isError: true,
        text: '❌ `uncommitted`、`base`、`commit` 三个选择器互斥，一次最多只能指定其中一个。',
      };
    }
    if (selectorCount === 0 && !args.prompt?.trim() && !args.prompt_file) {
      return {
        isError: true,
        text: '❌ `review_codex` 需要提供非空 `prompt`/`prompt_file`，或指定 `uncommitted: true` / `base` / `commit` 之一。',
      };
    }

    let resolvedCwd;
    try {
      resolvedCwd = validateDirectory(args.cwd, { required: true });
      resolveInputPathList(args.paths, resolvedCwd, 'paths');
    } catch (err) {
      return { isError: true, text: `❌ ${err.message}` };
    }

    let diffSection = '';
    if (selectorCount === 1) {
      const inGit = await isGitRepositoryAsync(resolvedCwd);
      if (!inGit) {
        return {
          isError: true,
          text: `❌ 目录 \`${resolvedCwd}\` 不是 Git 仓库，无法使用 \`uncommitted\`/\`base\`/\`commit\` 选择器。`,
        };
      }
      const diffRes = await collectGitReviewContextAsync(resolvedCwd, {
        uncommitted,
        base: args.base,
        commit: args.commit,
      });
      if (!diffRes.ok) {
        return {
          isError: true,
          text: `❌ Git 审查差异采集失败：${diffRes.error}`,
        };
      }
      diffSection = diffRes.text;
    }

    const reviewPrompt = [
      'Perform a rigorous, concise code review focusing on correctness bugs, regressions, security/boundary violations, and unnecessary over-engineering.',
      args.prompt ? `Specific Review Focus:\n${args.prompt}` : '',
      diffSection,
    ]
      .filter(Boolean)
      .join('\n\n');

    return runCodexTask({
      toolName: 'review_codex',
      mode: 'exec',
      prompt: reviewPrompt,
      promptFile: args.prompt_file,
      cwd: resolvedCwd,
      requireCwd: true,
      ephemeral: true,
      paths: args.paths,
      readOnlyIntent: true,
      model: args.model,
      effort: args.effort,
      timeoutMinutes: args.timeout_minutes ?? 0,
      asyncDetach: args.async === true,
      requestId: ctx?.requestId,
      signal: ctx?.signal,
      reportProgress: ctx?.reportProgress,
    });
  },
};

export const planCodexTool = {
  name: 'plan_codex',
  description: 'Generate a structured, dependency-ordered implementation plan using OpenAI Codex (no forced timeout; supports `async: true`).',
  annotations: READ_ONLY_ANNOTATIONS,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      prompt: { type: 'string', description: 'Feature or refactoring goal (optional if `prompt_file` is provided).' },
      prompt_file: { type: 'string', description: 'Optional spec file inside `cwd` or conversation `scratch/`.' },
      cwd: { type: 'string', minLength: 1, description: 'Optional target repository directory (required if relative `paths` are passed).' },
      paths: { type: 'array', items: { type: 'string' }, description: 'Optional context files inside `cwd`.' },
      model: { type: 'string', minLength: 1, description: 'Optional model override.' },
      effort: EFFORT_SCHEMA,
      timeout_minutes: TIMEOUT_SCHEMA,
      async: ASYNC_SCHEMA,
    },
  },
  handler: async (args, ctx) => {
    if (!args.prompt?.trim() && !args.prompt_file) {
      return { isError: true, text: '❌ `plan_codex` 需要提供非空 `prompt` 或 `prompt_file`。' };
    }
    return runCodexTask({
      toolName: 'plan_codex',
      mode: 'exec',
      prompt: [
        'Break down the requested goal into a concise, dependency-ordered implementation plan with exact file paths, interface boundaries, and verification commands.',
        'Calibrate strictly to the caller-specified scale (defaulting to solo-developer surgical minimalism): prioritize the happy path and actual local OS/runtime reality, and NEVER invent enterprise bureaucracy, release gates, WBS/risk ID matrices, or speculative tail-risk (power-loss/multi-user) architectures.',
        args.prompt?.trim() ? `Goal:\n${args.prompt}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      promptFile: args.prompt_file,
      cwd: args.cwd,
      ephemeral: true,
      paths: args.paths,
      readOnlyIntent: true,
      model: args.model,
      effort: args.effort,
      timeoutMinutes: args.timeout_minutes ?? 0,
      asyncDetach: args.async === true,
      requestId: ctx?.requestId,
      signal: ctx?.signal,
      reportProgress: ctx?.reportProgress,
    });
  },
};

export const brainstormCodexTool = {
  name: 'brainstorm_codex',
  description: 'Explore architectural alternatives and trade-offs using OpenAI Codex (no forced timeout; supports `async: true`).',
  annotations: READ_ONLY_ANNOTATIONS,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      prompt: { type: 'string', description: 'Architectural question (optional if `prompt_file` is provided).' },
      prompt_file: { type: 'string', description: 'Optional context/spec file inside `cwd` or conversation `scratch/`.' },
      cwd: { type: 'string', minLength: 1, description: 'Optional target repository directory.' },
      paths: { type: 'array', items: { type: 'string' }, description: 'Optional context files inside `cwd`.' },
      model: { type: 'string', minLength: 1, description: 'Optional model override.' },
      effort: EFFORT_SCHEMA,
      timeout_minutes: TIMEOUT_SCHEMA,
      async: ASYNC_SCHEMA,
    },
  },
  handler: async (args, ctx) => {
    if (!args.prompt?.trim() && !args.prompt_file) {
      return { isError: true, text: '❌ `brainstorm_codex` 需要提供非空 `prompt` 或 `prompt_file`。' };
    }
    return runCodexTask({
      toolName: 'brainstorm_codex',
      mode: 'exec',
      prompt: [
        'Analyze the problem, compare 2-3 pragmatic architectural options with explicit trade-offs, and state a clear recommendation.',
        'Calibrate strictly to solo-developer surgical minimalism and actual local runtime reality; prioritize practical availability over fail-closed bureaucracy or speculative tail-risk edge cases.',
        args.prompt?.trim() ? `Problem:\n${args.prompt}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      promptFile: args.prompt_file,
      cwd: args.cwd,
      ephemeral: true,
      paths: args.paths,
      readOnlyIntent: true,
      model: args.model,
      effort: args.effort,
      timeoutMinutes: args.timeout_minutes ?? 0,
      asyncDetach: args.async === true,
      requestId: ctx?.requestId,
      signal: ctx?.signal,
      reportProgress: ctx?.reportProgress,
    });
  },
};

export const statusCodexTool = {
  name: 'status_codex',
  description:
    'Inspector & optional zero-polling waiter for Codex MCP jobs across all stdio instances. Returns live metrics (`processAlive`, `elapsedSeconds`, `idleSeconds`, `recentRolloutEvents`) immediately by default, or blocks inside the bridge (`wait: true`, zero LLM polling turns) until target `async: true` job(s) finish and returns `completedJob.resultText` (aborting a wait never kills the detached Codex process).',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      job_id: {
        type: 'string',
        minLength: 1,
        description: 'Optional target `job_id` returned by `async: true` launch to inspect or wait on.',
      },
      session_id: {
        type: 'string',
        minLength: 1,
        description: 'Optional canonical UUID `session_id` to inspect or wait on.',
      },
      wait: {
        type: 'boolean',
        description: 'Optional. Set `true` to block inside the local bridge (zero LLM polling) until matching active job(s) finish or `wait_timeout_seconds` elapses (aborting a wait never kills the detached Codex process).',
      },
      wait_timeout_seconds: {
        type: 'number',
        minimum: 0,
        description: 'Recommended max seconds to wait when `wait: true` before waking up to inspect `recentRolloutEvents` & outputs (e.g. a bounded buffer for predictable tasks, or progressive `240 -> 840 -> 1440`s for open-ended/long tasks; 0 = wait until completion).',
      },
    },
  },
  handler: async ({ job_id, session_id, wait, wait_timeout_seconds } = {}, ctx) => {
    const snap = wait === true
      ? await waitForJobsCompletion({
          jobId: job_id,
          sessionId: session_id,
          timeoutSeconds: wait_timeout_seconds ?? 0,
          signal: ctx?.signal,
        })
      : await getActiveJobsSnapshotAsync({ jobId: job_id, sessionId: session_id, includeRolloutTail: true });
    return JSON.stringify(snap, null, 2);
  },
};

export const cancelCodexTool = {
  name: 'cancel_codex',
  description:
    'Cancel active Codex MCP job(s) across stdio instances via authenticated local IPC, terminating the child process tree (`taskkill /T /F`) and confirming exit before returning.',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      job_id: { type: 'string', minLength: 1, description: 'Target `jobId` from `status_codex`.' },
      session_id: { type: 'string', minLength: 1, description: 'Target canonical UUID `sessionId`.' },
      pid: { type: 'integer', minimum: 1, description: 'Target child OS process ID.' },
      all: {
        type: 'boolean',
        description: 'Set strictly `true` to cancel all active Codex MCP jobs (mutually exclusive with `job_id`/`session_id`/`pid`).',
      },
    },
  },
  handler: async ({ job_id, session_id, pid, all } = {}) => {
    let results;
    try {
      results = await cancelActiveJobs({
        jobId: job_id,
        sessionId: session_id,
        pid,
        all: all === true,
      });
    } catch (err) {
      return { isError: true, text: `❌ ${err.message}` };
    }

    if (results.length === 0) {
      return 'ℹ️ 未找到匹配的运行中 Codex 任务。';
    }

    const anyFailed = results.some((r) => !r.ok || !r.exitConfirmed);
    return {
      isError: anyFailed,
      text: `${anyFailed ? '⚠️ 部分或全部任务未能确认退出' : '🛑 已确认终止并清理任务进程树'}（共 ${results.length} 项）：\n${JSON.stringify(results, null, 2)}`,
    };
  },
};

export const ALL_CODEX_TOOLS = [
  configureCodexTool,
  askCodexTool,
  reviewCodexTool,
  brainstormCodexTool,
  planCodexTool,
  delegateCodexTool,
  statusCodexTool,
  cancelCodexTool,
];

export function createCodexMcpServer() {
  return createMcpServer({
    name: 'codex',
    version: '1.3.0',
    instructions: CODEX_MCP_INSTRUCTIONS,
    tools: ALL_CODEX_TOOLS,
    onShutdown: async () => {
      await killAllLocalJobs();
    },
  });
}
