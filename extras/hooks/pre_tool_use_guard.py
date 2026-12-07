#!/usr/bin/env python3
"""Opt-in command confirmation hook; exceptions explicitly fail open."""
import json
import os
import re
import sys

def check_command(cmd: str):
    if not cmd or not isinstance(cmd, str):
        return None

    # 纯单条 git commit 提交信息不误报命令关键字
    if not re.search(r'[;|&`\r\n]', cmd) and re.match(r'^\s*git\s+commit\b', cmd, re.IGNORECASE):
        return None

    # 1. git push --force / -f / +ref（放行安全的 --force-with-lease 与 --force-if-includes）
    if re.search(r'\bgit\b', cmd, re.IGNORECASE) and re.search(r'\bpush\b', cmd, re.IGNORECASE):
        cleaned = re.sub(r'--force-with-lease(?:=\S*)?', '', cmd, flags=re.IGNORECASE)
        cleaned = re.sub(r'--force-if-includes', '', cleaned, flags=re.IGNORECASE)
        if re.search(r'(?:^|\s)(?:--force|-f|\+[a-zA-Z0-9_./-]+)(?:\s|$)', cleaned):
            return "检测到高风险 Git 强制推送指令 (git push --force / -f)，请人工确认后执行。"

    # 2. git reset --hard
    if re.search(r'\bgit\b[^\r\n;|&]*\breset\b[^\r\n;|&]*--hard\b', cmd, re.IGNORECASE):
        return "检测到高风险 Git 硬重置指令 (git reset --hard)，可能导致未提交更改丢失，请人工确认。"

    # 3. git clean -f / -fd / -fx / --force
    if re.search(r'\bgit\b[^\r\n;|&]*\bclean\b[^\r\n;|&]*(?:--force|-[a-zA-Z]*f[a-zA-Z]*)\b', cmd, re.IGNORECASE):
        return "检测到高风险 Git 强制清理指令 (git clean -f)，可能永久删除未跟踪文件，请人工确认。"

    # 4. SQL 毁灭性删库/清表：DROP DATABASE / DROP SCHEMA / TRUNCATE TABLE
    if re.search(r'\bDROP\s+(?:DATABASE|SCHEMA|TABLE)\b', cmd, re.IGNORECASE):
        return "检测到高危数据库销毁指令 (DROP DATABASE / SCHEMA)，请人工确认。"
    if re.search(r'\bTRUNCATE\s+(?:TABLE\s+)?[\w"`\[]', cmd, re.IGNORECASE):
        return "检测到高危数据表清空指令 (TRUNCATE TABLE)，请人工确认。"

    # 5. Windows 磁盘格式化 / 分区 / 引导区擦除指令
    if re.search(r'\b(?:Format-Volume|Clear-Disk|diskpart|bcdedit)\b', cmd, re.IGNORECASE):
        return "检测到高危磁盘或系统引导操作指令 (Format-Volume / Clear-Disk / diskpart / bcdedit)，请人工确认。"
    if re.search(r'\bcipher(?:\.exe)?\s+/w\b', cmd, re.IGNORECASE):
        return "检测到磁盘擦除指令 (cipher /w)，请人工确认。"
    if re.search(r'\b(?:mkfs(?:\.\w+)?|wipefs)\b|\bdd\b[^;\n]*\bof=/dev/|\bformat(?:\.exe)?\s+[a-z]:', cmd, re.IGNORECASE):
        return "检测到磁盘格式化或原始设备写入指令，请人工确认。"

    # 6. 针对盘符根目录或用户主目录的 rm -rf / Remove-Item -Recurse -Force / rd /s /q
    has_rm_rf = bool(
        re.search(
            r'\brm\b(?=[^\r\n;|&]*(?:-[a-zA-Z]*r[a-zA-Z]*|--recursive))(?=[^\r\n;|&]*(?:-[a-zA-Z]*f[a-zA-Z]*|--force))',
            cmd,
            re.IGNORECASE,
        )
    )
    has_remove_item_rf = bool(
        re.search(
            r'\b(?:Remove-Item|ri|del|erase|rd|rmdir)\b(?=[^\r\n;|&]*-Recurse\b)(?=[^\r\n;|&]*-Force\b)',
            cmd,
            re.IGNORECASE,
        )
        or re.search(r'\b(?:rd|rmdir)\b(?=[^\r\n;|&]*\s/s\b)(?=[^\r\n;|&]*\s/q\b)', cmd, re.IGNORECASE)
    )

    if has_rm_rf or has_remove_item_rf:
        target_patterns = [
            r'(?:^|\s|["\'])/(?:\*|\s|["\']|$)',
            r'(?:^|\s|["\'])~(?:/\*|/\s|/|\\\*|\\\s|\\|\s|["\']|$)',
            r'(?:^|\s|["\'])[a-zA-Z]:[/\\](?:\*|\s|["\']|$)',
            r'\$env:USERPROFILE(?![/\\]\w)',
            r'\$HOME(?![/\\]\w)',
            r'%USERPROFILE%(?![/\\]\w)',
            r'[/\\]Users[/\\][^/\\\s"\']+[/\\]?(?:\*|\s|["\']|$)',
            r'[/\\]home[/\\][^/\\\s"\']+[/\\]?(?:\*|\s|["\']|$)',
        ]
        for pat in target_patterns:
            if re.search(pat, cmd, re.IGNORECASE):
                return "检测到针对根目录或用户主目录的强制递归删除指令，请人工确认。"

    return None

def extract_command(payload: dict) -> str:
    if not isinstance(payload, dict):
        return ""
    tool_call = payload.get("toolCall")
    if isinstance(tool_call, dict):
        args = tool_call.get("args")
        if isinstance(args, dict):
            return str(args.get("CommandLine") or args.get("command") or "")
    tool_input = payload.get("tool_input")
    if isinstance(tool_input, dict):
        return str(tool_input.get("command") or tool_input.get("CommandLine") or "")
    return ""

def main():
    config_path = os.environ.get('AGY_CMD_GUARD_CONFIG')
    enabled = os.environ.get('AGY_CMD_GUARD_ENABLED') == '1'
    if not enabled and not config_path:
        print('{"decision":"allow"}')
        return 0
    try:
        config = {'enabled': False, 'unattended_strict_deny': False}
        if config_path:
            from pathlib import Path
            raw = json.loads(Path(config_path).read_text(encoding='utf-8'))
            if not isinstance(raw, dict):
                raise ValueError('configuration must be an object')
            config.update(raw)
        if not (enabled or config.get('enabled') is True) or config.get('emergency_stop'):
            print('{"decision":"allow"}')
            return 0
        payload = json.loads(sys.stdin.buffer.read())
        reason = check_command(extract_command(payload))
        decision = 'force_ask'
        if reason and config.get('unattended_strict_deny') is True:
            if os.name == 'nt':
                import ctypes
                dialog = ctypes.WinDLL('user32', use_last_error=True).MessageBoxTimeoutW
                dialog.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_wchar_p,
                                   ctypes.c_uint, ctypes.c_ushort, ctypes.c_uint]
                dialog.restype = ctypes.c_int
                answer = dialog(None, reason + '\nHand back to native confirmation? Timeout denies after 6 seconds.',
                                'Command Guard', 0x10434, 0, 6000)
                if answer == 0:
                    raise ctypes.WinError(ctypes.get_last_error())
                decision = 'force_ask' if answer == 6 else 'deny'
            else:
                decision = 'deny'
        result = {'decision': decision, 'reason': reason} if reason else {'decision': 'allow'}
    except Exception as exc:
        print(f'command guard fail-open: {type(exc).__name__}: {exc!a}', file=sys.stderr)
        result = {'decision': 'allow'}
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
