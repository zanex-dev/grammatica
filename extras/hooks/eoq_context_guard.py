#!/usr/bin/env python3
"""Opt-in context reminders. Hook errors always release the invocation."""
import json
import os
import sys


DEFAULT_CONFIG = {
    'enabled': False, 'emergency_stop': False,
    'cold_ttl_sec': 250, 'cold_block_tokens': 30000,
    'cold_auto_rescue_draft': True, 'hot_nudge_tokens': 95000,
    'cliff_warn_tokens': 175000, 'cliff_tool_lock_tokens': 180000,
    'compact_reset_drop_tokens': 40000,
    'read_budget_enabled': False, 'read_budget_max_single_lines': 300,
    'read_budget_max_calls': 12,
    'exempt_workspace_names': [], 'exempt_input_prefixes': ['[KV-KeepAlive'],
    'bypass_tokens': ['!go', '/compact'],
    'handoff_dir_rel': '.agents/checkpoints', 'handoff_max_chars': 2400,
    'cliff_locked_tools': ['read_file', 'run_command', 'call_mcp_tool', 'search_web'],
}


def read_shared_tail_bytes(path, max_bytes=512 * 1024):
    """Open with read/write/delete sharing on Windows; never lock a writer."""
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes
        import msvcrt
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                                      ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.CreateFileW(str(path), 0x80000000, 7, None, 3, 0x80, None)
        if handle == ctypes.c_void_p(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            descriptor = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
        except OSError:
            kernel.CloseHandle(handle)
            raise
        stream = os.fdopen(descriptor, 'rb')
    else:
        stream = path.open('rb')
    with stream:
        size = stream.seek(0, 2)
        offset = max(0, size - max_bytes)
        stream.seek(offset)
        raw = stream.read(max_bytes)
    if offset:
        raw = raw.partition(b'\n')[2]
    return raw


def dispatch(payload, cfg, state_path, *, now=None):
    """Process one hook; caller owns the strict fail-open exception boundary."""
    from datetime import datetime, UTC
    from pathlib import Path
    import hashlib
    import time
    if not cfg.get('enabled') or cfg.get('emergency_stop'):
        return {}
    now = time.time() if now is None else now
    event = payload.get('hookEventName', 'PreInvocation')
    allow = {'decision': 'allow'} if event == 'PreToolUse' else {}
    workspace = Path(payload.get('cwd') or (payload.get('workspacePaths') or ['.'])[0]).resolve()
    if workspace.name in cfg['exempt_workspace_names']:
        return allow
    transcript_path = Path(payload['transcriptPath'])
    if transcript_path.name != 'transcript.jsonl':
        return allow
    raw = read_shared_tail_bytes(transcript_path)
    records = [json.loads(line) for line in raw.splitlines() if line.strip()]
    planners = [r for r in records if r.get('type') == 'PLANNER_RESPONSE' and
                (r.get('input_tokens') or r.get('cache_read_tokens') or r.get('cached_tokens') or r.get('cache_read_input_tokens'))]
    if not planners and not (event == 'PreToolUse' and cfg.get('read_budget_enabled') is True):
        return allow
    last = planners[-1] if planners else {'created_at': datetime.fromtimestamp(now, UTC).isoformat()}
    tokens = int(last.get('input_tokens') or 0) + int(last.get('cache_read_tokens') or last.get('cached_tokens') or last.get('cache_read_input_tokens') or 0)
    epoch = datetime.fromisoformat(last['created_at'].replace('Z', '+00:00')).timestamp()
    key = str(payload.get('conversationId') or hashlib.sha256(str(transcript_path).encode()).hexdigest()[:16])
    state_path = Path(state_path)
    states = json.loads(state_path.read_text(encoding='utf-8')) if state_path.exists() else {}
    state = states.setdefault(key, {})
    if state.get('peak', 0) - tokens >= cfg['compact_reset_drop_tokens']:
        state.clear()
    state['peak'] = max(state.get('peak', 0), tokens)
    text = payload.get('lastUserInput')
    if text is None:
        text = next((r.get('content', '') for r in reversed(records) if r.get('type') == 'USER_INPUT'), '')
    words = text.split()
    if event == 'PreInvocation':
        if '!unlock' in words:
            state['unrestricted'] = True
        elif '!lock' in words:
            state['unrestricted'] = False
    tool = payload.get('toolCall') or {}
    tool_id = str(tool.get('id') or payload.get('stepIdx') or '')
    if event == 'PostToolUse':
        # A matching, completed call can unlock; an error or rejected call never does.
        if tool_id and tool_id == state.pop('pending_tool', None):
            if not payload.get('error') and payload.get('status', 'DONE') == 'DONE':
                state['unrestricted'] = True
        result = {}
    elif event == 'PreInvocation' and ('!unlock' in words or '!lock' in words):
        result = {'injectSteps': [system_step('Context guard setting updated for this conversation.')]}
    elif state.get('unrestricted'):
        result = allow
    elif event == 'PreToolUse':
        if tokens >= cfg['cliff_tool_lock_tokens'] and tool.get('name') in cfg['cliff_locked_tools']:
            state['pending_tool'] = tool_id
            result = {'decision': 'force_ask', 'reason': f'Context is {tokens} tokens. Approve to continue, or save a handoff. Send !lock to restore the guard.'}
        else:
            result = allow
    elif any(text.startswith(p) for p in cfg['exempt_input_prefixes']) or any(w in words for w in cfg['bypass_tokens']):
        result = {}
    elif now - epoch >= cfg['cold_ttl_sec'] and tokens >= cfg['cold_block_tokens']:
        message = f'Context is cold ({tokens} tokens). Use a new conversation, /compact, or !go to continue once.'
        if cfg['cold_auto_rescue_draft']:
            target_dir = (workspace / cfg['handoff_dir_rel']).resolve()
            if not target_dir.is_relative_to(workspace):
                raise ValueError('handoff_dir_rel must stay inside the workspace')
            target_dir.mkdir(parents=True, exist_ok=True)
            name = hashlib.sha256(f'{key}:{epoch}'.encode()).hexdigest()[:16]
            target = target_dir / f'cold_rescue_{name}.md'
            if not target.exists():
                snippets = [str(r.get('content', ''))[:750] for r in records
                            if r.get('type') in {'USER_INPUT', 'PLANNER_RESPONSE'}][-6:]
                paths = []
                for record in records:
                    for call in record.get('tool_calls') or []:
                        args = call.get('args') or {}
                        path = args.get('TargetFile') or args.get('file_path') or args.get('path')
                        if path and path not in paths:
                            paths.append(str(path))
                body = '# Cold context rescue draft\n\nFile anchors:\n' + '\n'.join(paths[-12:]) + '\n\n' + '\n\n'.join(snippets)
                with target.open('x', encoding='utf-8') as output:
                    output.write(body[:cfg['handoff_max_chars']])
            message += f' Rescue draft: {target}'
        result = {'injectSteps': [{'errorMessage': {'userMessage': message}}], 'terminationBehavior': 'terminate'}
    else:
        band = 'cliff' if tokens >= cfg['cliff_warn_tokens'] else 'hot' if tokens >= cfg['hot_nudge_tokens'] else ''
        warned = state.setdefault('warned', [])
        if band and band not in warned:
            warned.extend(['hot', 'cliff'] if band == 'cliff' else ['hot'])
            result = {'injectSteps': [system_step(f'Context {band} reminder: {tokens} tokens. Finish the current stage and save a concise handoff.')]}
        else:
            result = {}
    if event == 'PreToolUse' and cfg.get('read_budget_enabled') is True and tool.get('name') in {'read_file', 'view_file'}:
        args = tool.get('args', {})
        if not isinstance(args, dict):
            raise ValueError('read arguments must be an object')
        start = args.get('StartLine', args.get('start_line'))
        end = args.get('EndLine', args.get('end_line'))
        bounded = type(start) is int and type(end) is int and 1 <= start <= end
        state['read_calls'] = state.get('read_calls', 0) + 1
        if not state.get('read_warned') and (not bounded or end - start + 1 > cfg['read_budget_max_single_lines']
                                            or state['read_calls'] >= cfg['read_budget_max_calls']):
            state['read_warned'] = True
            result['additionalContext'] = 'Read budget reminder: use code_outline.py to locate symbols, then read a focused line range.'
    state_path.parent.mkdir(parents=True, exist_ok=True)
    # One state file per conversation avoids collisions between independent windows.
    temporary = state_path.with_suffix(f'.{os.getpid()}.tmp')
    try:
        temporary.write_text(json.dumps(states), encoding='utf-8')
        temporary.replace(state_path)
    finally:
        temporary.unlink(missing_ok=True)
    return result


def system_step(text):
    return {'systemMessage': {'systemMessage': text, 'metadata': {'user_markdown': text}}}


def main():
    # No stdin read, transcript access, timers, or state writes on the disabled path.
    config_path = os.environ.get('AGY_EOQ_GUARD_CONFIG')
    enabled = os.environ.get('AGY_EOQ_GUARD_ENABLED') == '1'
    if not enabled and not config_path:
        print('{}')
        return 0
    try:
        from pathlib import Path
        cfg = dict(DEFAULT_CONFIG)
        if config_path:
            config = json.loads(Path(config_path).read_text(encoding='utf-8'))
            if not isinstance(config, dict):
                raise ValueError('configuration must be an object')
            cfg.update(config)
        cfg['enabled'] = enabled or cfg.get('enabled') is True
        if not cfg['enabled'] or cfg.get('emergency_stop'):
            print('{}')
            return 0
        payload = json.loads(sys.stdin.buffer.read())
        if '--event' in sys.argv:
            payload['hookEventName'] = sys.argv[sys.argv.index('--event') + 1]
        import hashlib
        identity = str(payload.get('conversationId') or payload.get('transcriptPath') or '')
        state_name = hashlib.sha256(identity.encode()).hexdigest()[:16] + '.json'
        state_path = Path(os.environ.get('AGY_EOQ_GUARD_STATE') or Path(payload.get('cwd', '.')) / '.runtime/eoq' / state_name)
        result = dispatch(payload, cfg, state_path)
    except Exception as exc:
        # A hook is advisory: report the fault on stderr and explicitly release the call.
        print(f'eoq guard fail-open: {type(exc).__name__}: {exc!a}', file=sys.stderr)
        result = {}
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
