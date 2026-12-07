#!/usr/bin/env node
// 本地受控 Codex MCP 启动入口（stdio JSON-RPC 2.0）

import { createCodexMcpServer } from '../src/index.js';

createCodexMcpServer().start();
