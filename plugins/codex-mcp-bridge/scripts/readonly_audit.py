#!/usr/bin/env python3
"""Run a Codex read-only audit and verify Git contents before and after execution."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tomllib


def git_fingerprint(repo: Path) -> str:
    digest = hashlib.sha256()
    for args in (("rev-parse", "HEAD"), ("status", "--porcelain=v1", "-z", "-uall"),
                 ("diff", "--binary"), ("diff", "--cached", "--binary")):
        result = subprocess.run(["git", *args], cwd=repo, capture_output=True)
        if result.returncode and args != ("rev-parse", "HEAD"):
            result.check_returncode()
        digest.update(result.stdout)
        digest.update(b"\0")
    paths = subprocess.run(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                           cwd=repo, capture_output=True, check=True).stdout
    for raw in sorted(set(paths.split(b"\0")) - {b""}):
        path = repo / os.fsdecode(raw)
        digest.update(raw + b"\0")
        digest.update(hashlib.sha256(os.readlink(path).encode()).digest() if path.is_symlink() else hashlib.sha256(path.read_bytes()).digest() if path.is_file() else b"missing")
    return digest.hexdigest()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cwd", "--repo", required=True)
    prompt = parser.add_mutually_exclusive_group(required=True)
    prompt.add_argument("--prompt")
    prompt.add_argument("--prompt-file")
    parser.add_argument("--output", "--output-file", "--output-report", required=True)
    parser.add_argument("--events-file")
    parser.add_argument("--meta-file")
    parser.add_argument("--session-id")
    parser.add_argument("--model", default=os.environ.get("CODEX_AUDIT_MODEL"))
    parser.add_argument("--effort", "--reasoning-effort", default="max")
    parser.add_argument("--timeout", type=float, default=2400)
    return parser


def build_command(codex: str, args: argparse.Namespace, config: Path) -> list[str]:
    servers = set()
    if config.is_file():
        servers.update(tomllib.loads(config.read_text(encoding="utf-8-sig")).get("mcp_servers", {}))
    cmd = [codex, "exec"]
    if args.session_id:
        cmd.append("resume")
    else:
        cmd += ["--sandbox", "read-only", "-C", str(Path(args.cwd).resolve())]
    for setting in ('sandbox_mode="read-only"', 'windows.sandbox="unelevated"',
                    'approval_policy="never"', 'service_tier="default"',
                    "features.fast_mode=false", "features.ultrafast_mode=false"):
        cmd += ["-c", setting]
    for server in sorted(servers):
        cmd += ["-c", f"mcp_servers.{json.dumps(server)}.enabled=false"]
    if args.model:
        cmd += ["-m", args.model]
    cmd += ["-c", f"model_reasoning_effort={json.dumps(args.effort)}",
            "--json", "-o", str(Path(args.output).resolve())]
    if args.session_id:
        cmd.append(args.session_id)
    return cmd + ["-"]


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("--timeout must be a finite positive number")
    repo = Path(args.cwd).resolve(strict=True)
    output = Path(args.output).resolve()
    events = Path(args.events_file or str(output) + ".events.jsonl").resolve()
    meta = Path(args.meta_file or str(output) + ".meta.json").resolve()
    prompt_file = Path(args.prompt_file).resolve() if args.prompt_file else None
    if len({output, events, meta}) != 3 or any(p.is_relative_to(repo) or p == prompt_file for p in (output, events, meta)):
        parser.error("outputs must be distinct, outside --cwd, and must not overwrite the prompt file")
    prompt = prompt_file.read_text(encoding="utf-8-sig") if prompt_file else args.prompt
    if not prompt.strip():
        parser.error("prompt must not be empty")
    before = git_fingerprint(repo)
    config = Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))) / "config.toml"
    codex = os.environ.get("CODEX_CLI_PATH") or shutil.which("codex.exe" if os.name == "nt" else "codex")
    if not codex:
        parser.error("Codex executable not found; set CODEX_CLI_PATH")
    cmd = build_command(codex, args, config)
    for path in (output, events, meta):
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists():
            parser.error(f"output already exists: {path}; choose a new report path")
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
    timed_out = False
    with events.open("wb") as event_log:
        try:
            result = subprocess.run(cmd, cwd=repo, input=prompt.encode("utf-8"), stdout=event_log,
                                    stderr=subprocess.PIPE, timeout=args.timeout, env=env)
            rc, stderr = result.returncode, result.stderr
        except subprocess.TimeoutExpired as exc:
            rc, stderr, timed_out = 124, exc.stderr or b"", True
    after = git_fingerprint(repo)
    session = args.session_id
    for line in events.read_text(encoding="utf-8").splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError as exc:
            print(f"Invalid audit event: {exc}", file=sys.stderr)
            rc = rc or 1
            continue
        if event.get("type") == "thread.started":
            session = event.get("thread_id") or session
    report_ok = output.is_file() and output.stat().st_size > 0
    exit_code = 2 if before != after else rc if rc else 0 if report_ok else 1
    result_meta = dict(returncode=rc, exit_code=exit_code, timed_out=timed_out, session_id=session,
                       cage_intact=before == after, pre_fingerprint=before, post_fingerprint=after,
                       report_exists=report_ok, stderr_tail=stderr.decode("utf-8", errors="replace")[-2000:])
    meta.write_text(json.dumps(result_meta, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result_meta, ensure_ascii=False))
    if stderr:
        print(result_meta["stderr_tail"], file=sys.stderr)
    print(f"report_path={output}")
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
