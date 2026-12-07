#!/usr/bin/env python3
"""Run one BRIEF with host-side file fences, a live watchdog and a diff review."""
import argparse
import ast
import difflib
import fnmatch
import hashlib
import json
import math
import os
from pathlib import Path, PureWindowsPath
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import tomllib

SELF_REVIEW_PREAMBLE = '''Review only this run's incremental diff and affected callers, read-only.
Knife 1: find scope violations, silent exception handlers and needless abstractions.
Knife 2: probe correctness, security boundaries and regressions with focused examples.
Do not expand into a repository-wide audit. Report [P0]/[P1] blockers with file/line evidence.
Finish with exactly VERDICT: PASS or VERDICT: REWORK. Record P2/P3 separately; do not rework them.
'''


def relative_spec(value):
    value = value.replace('\\', '/').removeprefix('./').rstrip('/')
    if not value or value == '.' or '..' in value.split('/') or value.startswith('/') or PureWindowsPath(value).drive:
        raise ValueError(f'path must be relative and contained: {value}')
    if value.split('/')[0].lower() == '.git':
        raise ValueError('Git metadata cannot be writable')
    return value


def parse_brief(path):
    """Parse a deliberately small frontmatter subset: scalars and block lists."""
    path = Path(path).resolve(strict=True)
    lines = path.read_text(encoding='utf-8-sig').splitlines()
    if not lines or lines[0] != '---':
        raise ValueError('BRIEF requires frontmatter')
    end = next((i for i in range(1, len(lines)) if lines[i] == '---'), None)
    if end is None:
        raise ValueError('unterminated frontmatter')
    fields, key = {}, None
    list_keys = {'allowed_paths', 'locked_files', 'verify_commands'}
    for line in lines[1:end]:
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        item = re.fullmatch(r'\s+-\s+(.+)', line)
        if item and key in list_keys and isinstance(fields[key], list):
            fields[key].append(item[1].strip().strip('"\''))
            continue
        match = re.fullmatch(r'([a-z_]+):\s*(.*)', line)
        if not match or match[1] in fields:
            raise ValueError(f'invalid or duplicate field: {line}')
        key, value = match.groups()
        if key in list_keys:
            if value not in ('', '[]'):
                raise ValueError(f'{key} requires a block list')
            fields[key] = []
        else:
            fields[key] = value.strip().strip('"\'')
    if not fields.get('cwd') or not fields.get('allowed_paths'):
        raise ValueError('cwd and nonempty allowed_paths are required')
    fields['cwd'] = (path.parent / fields['cwd']).expanduser().resolve(strict=True)
    for key in list_keys:
        fields.setdefault(key, [])
    for key in ('allowed_paths', 'locked_files'):
        fields[key] = [relative_spec(v) for v in fields[key]]
        for value in fields[key]:
            if not any(c in value for c in '*?[') and not (fields['cwd']/value).resolve().is_relative_to(fields['cwd']):
                raise ValueError(f'path escapes workspace: {value}')
    for key, default in [('max_added_lines', 400), ('max_new_files', 10)]:
        fields[key] = int(fields.get(key, default))
        if fields[key] < 0:
            raise ValueError(f'{key} must be nonnegative')
    fields['body'] = '\n'.join(lines[end+1:]).strip()
    if not fields['body']:
        raise ValueError('BRIEF body must not be empty')
    return fields


def matches(path, specs):
    if os.name == 'nt':
        path, specs = path.casefold(), [s.casefold() for s in specs]
    return any(fnmatch.fnmatchcase(path, s) if any(c in s for c in '*?[')
               else path == s or path.startswith(s + '/') for s in specs)


def snapshot(cwd):
    """Fingerprint all project files, including ignored files, without following links."""
    result = {}
    for folder, dirs, files in os.walk(cwd, followlinks=False):
        dirs[:] = [d for d in dirs if d != '.git']
        parent = Path(folder)
        for name in [*files, *(d for d in dirs if (parent/d).is_symlink())]:
            path = parent / name
            rel = path.relative_to(cwd).as_posix()
            raw = os.readlink(path).encode() if path.is_symlink() else path.read_bytes()
            result[rel] = {'sha256': hashlib.sha256(raw).hexdigest(), 'raw': raw, 'link': path.is_symlink()}
    return result


def check_fences(cwd, brief, before):
    after = snapshot(cwd)
    changed = sorted(p for p in before.keys() | after.keys() if before.get(p) != after.get(p))
    errors, added_lines, diffs = [], 0, []
    new_files = [p for p in changed if p not in before]
    for rel in changed:
        if not matches(rel, brief['allowed_paths']):
            errors.append(f'allowed_paths violation: {rel}')
        if matches(rel, brief['locked_files']):
            errors.append(f'locked_files SHA-256 violation: {rel}')
        path = cwd / rel
        if not path.resolve().is_relative_to(cwd):
            errors.append(f'symlink escape: {rel}')
        old = before.get(rel, {}).get('raw', b'')
        new = after.get(rel, {}).get('raw', b'')
        try:
            old_lines, new_lines = old.decode('utf-8-sig').splitlines(), new.decode('utf-8-sig').splitlines()
        except UnicodeError:
            errors.append(f'line budget cannot count non-UTF-8 change: {rel}')
            continue
        if b'\0' in old or b'\0' in new:
            errors.append(f'line budget cannot count binary change: {rel}')
            continue
        added = set()
        for tag, _, _, j1, j2 in difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False).get_opcodes():
            if tag in {'insert', 'replace'}:
                added.update(range(j1 + 1, j2 + 1))
        added_lines += len(added)
        diffs.extend(difflib.unified_diff(old_lines, new_lines, fromfile='a/'+rel, tofile='b/'+rel, lineterm=''))
        if rel.endswith('.py') and new:
            try:
                tree = ast.parse(new.decode('utf-8-sig'), filename=rel)
            except SyntaxError as exc:
                errors.append(f'Python syntax: {rel}:{exc.lineno}: {exc.msg}')
                continue
            for node in ast.walk(tree):
                if not isinstance(node, ast.ExceptHandler):
                    continue
                span = set(range(node.lineno, node.end_lineno + 1))
                broad = node.type is None or any(isinstance(n, ast.Name) and n.id in {'Exception', 'BaseException'}
                                                for n in ast.walk(node.type))
                silent = len(node.body) == 1 and (isinstance(node.body[0], ast.Pass) or
                         isinstance(node.body[0], ast.Expr) and isinstance(node.body[0].value, ast.Constant)
                         and node.body[0].value.value is Ellipsis)
                if added & span and broad and silent:
                    errors.append(f'silent exception handler: {rel}:{node.lineno}')
    if added_lines > brief['max_added_lines']:
        errors.append(f'max_added_lines exceeded: {added_lines} > {brief["max_added_lines"]}')
    if len(new_files) > brief['max_new_files']:
        errors.append(f'max_new_files exceeded: {len(new_files)}')
    return errors, {'changed_files': changed, 'new_files': new_files, 'added_lines': added_lines,
                    'diff': '\n'.join(diffs)}


def validate_resume(state):
    if state.get('resume_count', 0) >= 1 or state.get('turns', 0) > 30 or state.get('compacted'):
        raise ValueError('resume fuse: use a fresh context after one resume, 30 turns, or compaction')
    if state.get('running'):
        raise ValueError('resume refused: previous run is still marked active')


def build_command(binary, cwd, output, *, model=None, review=False, resume=None):
    command = [binary, 'exec']
    if resume:
        command += ['resume']
    else:
        command += ['--sandbox', 'read-only' if review else 'workspace-write', '-C', str(cwd)]
    command += ['-c', 'approval_policy="never"', '-c', 'windows.sandbox="unelevated"',
                '-c', 'sandbox_mode=' + json.dumps('read-only' if review else 'workspace-write')]
    config = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex') / 'config.toml'
    if config.is_file():
        for name in tomllib.loads(config.read_text(encoding='utf-8-sig')).get('mcp_servers', {}):
            command += ['-c', f'mcp_servers.{json.dumps(name)}.enabled=false']
    if model:
        command += ['-m', model]
    command += ['--json', '-o', str(output)]
    if resume:
        command.append(resume)
    return command + ['-']


def stop_process(process):
    if os.name == 'nt':
        result = subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'], capture_output=True)
        if result.returncode and process.poll() is None:
            raise RuntimeError(result.stderr.decode(errors='replace'))
    else:
        import signal
        os.killpg(process.pid, signal.SIGKILL)
    process.wait(timeout=10)


def run_live(command, prompt, cwd, outdir, idle_timeout, hard_timeout):
    """Drain both pipes, record liveness, kill the process tree when activity stops."""
    messages = queue.Queue()
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE='1', PYTHONUTF8='1')
    process = subprocess.Popen(command, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, env=env, start_new_session=os.name != 'nt',
                               creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    def drain(pipe, kind):
        try:
            for line in iter(pipe.readline, b''):
                messages.put((kind, line))
        finally:
            pipe.close()
            messages.put((kind, None))
    threads = [threading.Thread(target=drain, args=(pipe, kind))
               for pipe, kind in [(process.stdout, 'stdout'), (process.stderr, 'stderr')]]
    for thread in threads:
        thread.start()
    started = last = time.monotonic()
    session, turns, compacted, closed, timeout = None, 0, False, 0, False
    try:
        try:
            process.stdin.write(prompt.encode('utf-8'))
            process.stdin.close()
        except BrokenPipeError:
            print('Codex closed stdin before consuming the prompt', file=sys.stderr)
        with (outdir/'events.jsonl').open('wb') as events, (outdir/'stderr.log').open('wb') as stderr:
            while closed < 2 or process.poll() is None:
                tick = time.monotonic()
                if tick-started > hard_timeout or tick-last > idle_timeout:
                    stop_process(process)
                    timeout = True
                    break
                try:
                    kind, line = messages.get(timeout=0.25)
                except queue.Empty:
                    continue
                if line is None:
                    closed += 1
                    continue
                last = time.monotonic()
                (events if kind == 'stdout' else stderr).write(line)
                if kind == 'stdout':
                    event = json.loads(line)
                    if event.get('type') == 'thread.started':
                        session = event.get('thread_id')
                    turns += event.get('type') == 'turn.completed'
                    compacted |= 'compact' in str(event.get('type', '')).lower() or 'compact' in str(event.get('item', {}).get('type', '')).lower()
                live = {'pid': process.pid, 'elapsed_seconds': round(last-started, 1),
                        'last_activity': time.time(), 'session_id': session, 'turns': turns}
                (outdir/'live.json').write_text(json.dumps(live), encoding='utf-8')
        code = 124 if timeout else process.wait(timeout=10)
    finally:
        if process.poll() is None:
            stop_process(process)
        for thread in threads:
            thread.join(timeout=10)
    return {'returncode': code, 'session_id': session, 'turns': turns, 'compacted': compacted}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--brief', type=Path, required=True)
    parser.add_argument('--output-dir', type=Path, required=True)
    parser.add_argument('--model', default=os.environ.get('CODEX_BUILD_MODEL'))
    parser.add_argument('--review-model', default=os.environ.get('CODEX_REVIEW_MODEL'))
    parser.add_argument('--resume', action='store_true')
    parser.add_argument('--idle-timeout', type=float, default=300)
    parser.add_argument('--hard-timeout', type=float, default=3600)
    parser.add_argument('--on-complete-cmd', help='Explicit user shell hook; CODEX_BRIEF_REPORT gives the report path')
    args = parser.parse_args(argv)
    for timeout in [args.idle_timeout, args.hard_timeout]:
        if not math.isfinite(timeout) or timeout <= 0:
            parser.error('timeouts must be finite and positive')
    brief = parse_brief(args.brief)
    cwd, outdir = brief['cwd'], args.output_dir.resolve()
    if outdir.is_relative_to(cwd):
        parser.error('--output-dir must be outside the target workspace')
    binary = os.environ.get('CODEX_CLI_PATH') or shutil.which('codex.exe' if os.name == 'nt' else 'codex')
    if not binary:
        parser.error('Codex executable not found; set CODEX_CLI_PATH')
    outdir.mkdir(parents=True, exist_ok=True)
    state_path = outdir/'result.json'
    brief_hash = hashlib.sha256(args.brief.read_bytes()).hexdigest()
    previous = {}
    if args.resume:
        previous = json.loads(state_path.read_text(encoding='utf-8'))
        validate_resume(previous)
        if previous.get('brief_sha256') != brief_hash or previous.get('cwd') != str(cwd) or not previous.get('session_id'):
            parser.error('resume requires the same BRIEF, workspace and a persisted session')
    elif any(outdir.iterdir()):
        parser.error('choose an empty --output-dir for a fresh run')
    # Exclusive lifetime lock: concurrent invocations may not share report/state files.
    lock = outdir/'run.lock'
    with lock.open('x', encoding='utf-8') as stream:
        stream.write(str(os.getpid()))
    result = dict(previous, running=True, cwd=str(cwd), brief_sha256=brief_hash,
                  resume_count=previous.get('resume_count', 0) + int(args.resume))
    try:
        state_path.write_text(json.dumps(result), encoding='utf-8')
        before = snapshot(cwd)
        prompt = ('Implement only the attached brief. Do not commit or touch paths outside allowed_paths. '
                  'Keep locked_files intact and stay within the added-line budget. Run the specified checks.\n\n'
                  + json.dumps({k:v for k,v in brief.items() if k != 'cwd'}, ensure_ascii=False))
        build_dir = outdir/('resume' if args.resume else 'build')
        build_dir.mkdir()
        report = build_dir/'response.md'
        build = run_live(build_command(binary, cwd, report, model=args.model,
                                      resume=previous.get('session_id') if args.resume else None),
                         prompt, cwd, build_dir, args.idle_timeout, args.hard_timeout)
        errors, summary = check_fences(cwd, brief, before)
        if build['returncode']:
            errors.append(f'Codex build exited {build["returncode"]}')
        if not report.is_file() or not report.stat().st_size:
            errors.append('missing build response')
        checks = []
        if not errors:
            for command in brief['verify_commands']:
                check = subprocess.run(command, cwd=cwd, shell=True, capture_output=True,
                                       timeout=args.hard_timeout,
                                       env=dict(os.environ, PYTHONDONTWRITEBYTECODE='1'))
                checks.append({'command': command, 'returncode': check.returncode,
                               'stdout': check.stdout.decode('utf-8', errors='replace')[-4000:],
                               'stderr': check.stderr.decode('utf-8', errors='replace')[-4000:]})
                if check.returncode:
                    errors.append(f'verify failed: {command}')
        review = None
        if not errors and summary['changed_files']:
            review_dir = outdir/('resume-review' if args.resume else 'review')
            review_dir.mkdir()
            review_output = review_dir/'response.md'
            review_before = snapshot(cwd)
            review = run_live(build_command(binary, cwd, review_output, model=args.review_model, review=True),
                              SELF_REVIEW_PREAMBLE + '\nBRIEF:\n' + brief['body'] + '\nDIFF:\n' + summary['diff'],
                              cwd, review_dir, args.idle_timeout, args.hard_timeout)
            text = review_output.read_text(encoding='utf-8') if review_output.is_file() else ''
            if review['returncode'] or not re.search(r'^VERDICT: PASS\s*$', text, re.M) or re.search(r'\[P[01]\]', text):
                errors.append('incremental review did not pass')
            if snapshot(cwd) != review_before:
                errors.append('read-only review changed workspace content')
        final_errors, summary = check_fences(cwd, brief, before)
        errors = sorted(set(errors + final_errors))
        result.update(build, running=False, turns=previous.get('turns', 0)+build['turns'],
                      session_id=build['session_id'] or previous.get('session_id'),
                      compacted=previous.get('compacted', False) or build['compacted'],
                      errors=errors, verification=checks, review=review, fences=summary,
                      exit_code=2 if errors else 0)
    except Exception as exc:
        result.update(running=False, exit_code=1, errors=[f'{type(exc).__name__}: {exc}'])
        print(result['errors'][0], file=sys.stderr)
    finally:
        state_path.write_text(json.dumps(result, indent=2), encoding='utf-8')
        lock.unlink()
    report_path = outdir/'handoff.md'
    report_path.write_text('# Brief handoff\n\n' + f'Exit code: {result["exit_code"]}\n\n'
                           + f'Details: {state_path}\n\n' + '\n'.join(result.get('errors', [])), encoding='utf-8')
    print(f'report_path={report_path}')
    print(f'result_path={state_path}')
    if args.on_complete_cmd:
        completed = subprocess.run(args.on_complete_cmd, shell=True,
                                   env=dict(os.environ, CODEX_BRIEF_REPORT=str(report_path)))
        if completed.returncode:
            return completed.returncode
    return result['exit_code']


if __name__ == '__main__':
    raise SystemExit(main())
