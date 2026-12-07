// 零依赖 stdio JSON-RPC 2.0 MCP 服务端引擎（v1.1 硬化版）
// 严格执行 MCP 2025-06-18 信封与生命周期校验、入参 Schema 校验、入站帧大小限制、关机入口封锁与 EPIPE 防护。

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2024-11-05'];
export const MAX_INBOUND_FRAME_BYTES = 2 * 1024 * 1024; // 2 MiB

function isValidRequestId(id) {
  return (typeof id === 'string' && id.length > 0) || Number.isSafeInteger(id);
}

/**
 * 轻量严格运行时 JSON Schema 校验器（覆盖 MCP 工具所需的 object / required / additionalProperties / 基本类型 / enum / 范围）
 */
export function validateToolArguments(schema, args) {
  if (!schema || schema.type !== 'object') return null;
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return 'Tool arguments must be a JSON object.';
  }

  const props = schema.properties || {};
  const required = Array.isArray(schema.required) ? schema.required : [];

  for (const reqKey of required) {
    if (!Object.hasOwn(args, reqKey) || args[reqKey] === undefined || args[reqKey] === null) {
      return `Missing required parameter: "${reqKey}".`;
    }
  }

  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(props, key)) {
        return `Unknown parameter: "${key}".`;
      }
    }
  }

  for (const [key, val] of Object.entries(args)) {
    if (val === undefined) continue;
    if (!Object.hasOwn(props, key)) continue;
    const rule = props[key];
    if (!rule) continue;

    if (rule.type === 'string') {
      if (typeof val !== 'string') return `Parameter "${key}" must be a string.`;
      if (rule.minLength !== undefined && val.length < rule.minLength) {
        return `Parameter "${key}" must be at least ${rule.minLength} characters.`;
      }
      if (Array.isArray(rule.enum) && !rule.enum.includes(val)) {
        return `Parameter "${key}" must be one of: ${rule.enum.join(', ')}.`;
      }
    } else if (rule.type === 'boolean') {
      if (typeof val !== 'boolean') return `Parameter "${key}" must be a boolean (true or false).`;
    } else if (rule.type === 'number' || rule.type === 'integer') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        return `Parameter "${key}" must be a finite number.`;
      }
      if (rule.type === 'integer' && !Number.isSafeInteger(val)) {
        return `Parameter "${key}" must be an safe integer.`;
      }
      if (rule.minimum !== undefined && val < rule.minimum) {
        return `Parameter "${key}" must be >= ${rule.minimum}.`;
      }
      if (rule.maximum !== undefined && val > rule.maximum) {
        return `Parameter "${key}" must be <= ${rule.maximum}.`;
      }
    } else if (rule.type === 'array') {
      if (!Array.isArray(val)) return `Parameter "${key}" must be an array.`;
      if (rule.items?.type === 'string') {
        for (let i = 0; i < val.length; i++) {
          if (typeof val[i] !== 'string' || val[i].length === 0) {
            return `Parameter "${key}[${i}]" must be a non-empty string.`;
          }
        }
      }
    }
  }

  return null;
}

export function createMcpServer({ name, version = '1.1.1', instructions, tools = [], onShutdown }) {
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const inFlight = new Map();
  let initialized = false;
  let shuttingDown = false;

  function send(payload) {
    try {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // 忽略管道已断开时的写异常
    }
  }

  function ok(id, result) {
    send({ jsonrpc: '2.0', id, result });
  }

  function fail(id, code, message) {
    send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  function notifyProgress(progressToken, progress, total, message) {
    if (shuttingDown || progressToken === undefined || progressToken === null) return;
    if (typeof progressToken !== 'string' && !Number.isSafeInteger(progressToken)) return;
    send({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {
        progressToken,
        progress,
        ...(total !== undefined ? { total } : {}),
        ...(message ? { message } : {}),
      },
    });
  }

  async function handleMessage(msg) {
    // MCP 2025-06-18 不支持 JSON-RPC batch 数组；对非法信封明确返回 -32600
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return fail(null, -32600, 'Invalid Request: expected a single JSON-RPC 2.0 object.');
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const rawId = msg.id;
    const validId = hasId && isValidRequestId(rawId);

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || msg.method.length === 0) {
      return fail(validId ? rawId : null, -32600, 'Invalid Request: jsonrpc must be "2.0" and method must be a non-empty string.');
    }

    // 区分 JSON-RPC Notification（无 id 字段）与 Request（带合法字符串/整数 id）
    if (!hasId) {
      if (shuttingDown) return;
      if (msg.method === 'notifications/initialized' || msg.method === 'initialized') {
        return;
      }
      if (msg.method === 'notifications/cancelled') {
        const targetId = msg.params?.requestId;
        if (isValidRequestId(targetId) && inFlight.has(targetId)) {
          inFlight.get(targetId).controller.abort(new Error(String(msg.params?.reason || 'Cancelled by MCP client')));
        }
      }
      // 其他通知不执行任何仅限 Request 的方法且绝不回包
      return;
    }

    // 带 id 字段但 id 为 null / 布尔 / 对象 / 浮点数：违反 MCP Request ID 规范
    if (!validId) {
      return fail(null, -32600, 'Invalid Request: request id must be a non-empty string or safe integer (null is not permitted).');
    }

    if (shuttingDown) {
      return fail(rawId, -32000, 'Server is shutting down and no longer accepting new requests.');
    }

    if (inFlight.has(rawId)) {
      return fail(rawId, -32600, `Duplicate in-flight request id: ${String(rawId)}`);
    }

    const { method, params } = msg;
    if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
      return fail(rawId, -32602, 'Invalid params: params must be an object when provided.');
    }

    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        initialized = true;
        return ok(rawId, {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name, version },
          ...(instructions ? { instructions } : {}),
        });
      }

      case 'ping':
        return ok(rawId, {});

      case 'tools/list': {
        if (!initialized) {
          return fail(rawId, -32002, 'Server not initialized: call "initialize" before "tools/list".');
        }
        return ok(rawId, {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            ...(t.annotations ? { annotations: t.annotations } : {}),
          })),
        });
      }

      case 'tools/call': {
        if (!initialized) {
          return fail(rawId, -32002, 'Server not initialized: call "initialize" before "tools/call".');
        }
        const toolName = params?.name;
        if (typeof toolName !== 'string' || !toolName) {
          return fail(rawId, -32602, 'Invalid params: missing string "name" for tools/call.');
        }
        const tool = toolMap.get(toolName);
        if (!tool) {
          return fail(rawId, -32602, `Unknown tool: ${toolName}`);
        }

        const rawArgs = params?.arguments === undefined ? {} : params.arguments;
        const validationError = validateToolArguments(tool.inputSchema, rawArgs);
        if (validationError) {
          return fail(rawId, -32602, `Invalid arguments for ${toolName}: ${validationError}`);
        }

        const progressToken = params?._meta?.progressToken;
        const controller = new AbortController();
        let progressStep = 0;
        const reportProgress = (message) => {
          progressStep += 1;
          notifyProgress(progressToken, progressStep, undefined, message);
        };

        const runPromise = (async () => {
          let reply = null;
          try {
            const res = await tool.handler(rawArgs, {
              requestId: rawId,
              signal: controller.signal,
              reportProgress,
            });
            if (!controller.signal.aborted) {
              const text = typeof res === 'string' ? res : res?.text ?? '';
              const isError = typeof res === 'string' ? false : Boolean(res?.isError);
              reply = { content: [{ type: 'text', text }], isError };
            }
          } catch (err) {
            if (!controller.signal.aborted) {
              reply = {
                content: [{ type: 'text', text: `❌ [${name}] ${err?.message || String(err)}` }],
                isError: true,
              };
            }
          } finally {
            inFlight.delete(rawId);
          }

          if (reply && !shuttingDown) {
            ok(rawId, reply);
          }
        })();

        inFlight.set(rawId, { controller, promise: runPromise });
        await runPromise;
        return;
      }

      default:
        return fail(rawId, -32601, `Method not found: ${method}`);
    }
  }

  function handleRawLine(line) {
    if (shuttingDown) return Promise.resolve();
    const byteLen = Buffer.byteLength(line, 'utf8');
    if (byteLen > MAX_INBOUND_FRAME_BYTES) {
      fail(null, -32600, `Inbound JSON-RPC frame exceeds limit (${MAX_INBOUND_FRAME_BYTES} bytes).`);
      return Promise.resolve();
    }
    const trimmed = line.trim();
    if (!trimmed) return Promise.resolve();
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      fail(null, -32700, 'Parse error: invalid JSON.');
      return Promise.resolve();
    }
    return Promise.resolve(handleMessage(parsed)).catch(() => {});
  }

  let shutdownPromise = null;
  function shutdown(exitCode = 0, { exitProcess = true } = {}) {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    const deadline = Date.now() + 4000;

    try {
      process.stdin?.pause?.();
    } catch {
      // 忽略关闭输入流异常
    }

    for (const entry of inFlight.values()) {
      entry.controller.abort(new Error('MCP server shutting down'));
    }

    shutdownPromise = (async () => {
      if (typeof onShutdown === 'function') {
        try {
          await onShutdown();
        } catch (err) {
          console.error(`[${name}] Shutdown failed: ${err.message}`);
          exitCode = 1;
        }
      }

      const pendingPromises = [...inFlight.values()].map((e) => e.promise);
      if (pendingPromises.length > 0) {
        const remainingMs = Math.max(100, deadline - Date.now());
        let deadlineTimer;
        try {
          await Promise.race([
            Promise.allSettled(pendingPromises),
            new Promise((r) => { deadlineTimer = setTimeout(r, remainingMs); }),
          ]);
        } finally {
          clearTimeout(deadlineTimer);
        }
      }

      if (exitProcess) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 250);
          timer.unref?.();
          try {
            process.stdout.write('', () => {
              clearTimeout(timer);
              resolve();
            });
          } catch {
            clearTimeout(timer);
            resolve();
          }
        });
        process.exit(exitCode);
      }
    })();

    return shutdownPromise;
  }

  function start() {
    process.stdout.on('error', () => {});
    process.stdin.on('error', () => {});

    let oversizeLineDropped = false;
    let chunkBuf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      if (shuttingDown) return;
      let idx = 0;
      while (idx < chunk.length) {
        const nl = chunk.indexOf('\n', idx);
        if (nl === -1) {
          const piece = chunk.slice(idx);
          if (!oversizeLineDropped) {
            if (Buffer.byteLength(chunkBuf, 'utf8') + Buffer.byteLength(piece, 'utf8') > MAX_INBOUND_FRAME_BYTES) {
              chunkBuf = '';
              oversizeLineDropped = true;
              fail(null, -32600, `Inbound JSON-RPC frame exceeds limit (${MAX_INBOUND_FRAME_BYTES} bytes).`);
            } else {
              chunkBuf += piece;
            }
          }
          break;
        }
        const piece = chunk.slice(idx, nl);
        idx = nl + 1;
        if (oversizeLineDropped) {
          oversizeLineDropped = false;
          chunkBuf = '';
          continue;
        }
        const fullLine = chunkBuf + piece;
        chunkBuf = '';
        handleRawLine(fullLine);
      }
    });

    process.stdin.on('end', () => shutdown(0));
    process.stdin.on('close', () => shutdown(0));
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(sig, () => shutdown(0));
    }
  }

  return { start, handleMessage, handleRawLine, shutdown };
}
