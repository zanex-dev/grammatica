import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from unittest.mock import patch

import unittest
import tempfile

ROOT = Path(__file__).resolve().parents[1]
EOQ = 'extras/hooks/eoq_context_guard.py'
CMD = 'extras/hooks/pre_tool_use_guard.py'
DISPATCH = 'extras/codex-brief-runner/dispatch_codex.py'
AUDIT = 'plugins/codex-mcp-bridge/scripts/readonly_audit.py'


def module(relative):
    spec = importlib.util.spec_from_file_location(Path(relative).stem, ROOT / relative)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def run(relative, *args, payload=None, env=None):
    result = subprocess.run(
        [sys.executable, str(ROOT / relative), *map(str, args)],
        input=payload, capture_output=True, text=True, encoding='utf-8',
        env=dict(os.environ, PYTHONDONTWRITEBYTECODE='1', **(env or {})), timeout=10,
    )
    assert result.returncode == 0, result.stderr
    return result.stdout


def transcript(path, tokens, epoch):
    from datetime import datetime, UTC
    records = [
        {'type': 'PLANNER_RESPONSE', 'step_index': 1, 'input_tokens': tokens,
         'created_at': datetime.fromtimestamp(epoch, UTC).isoformat(), 'content': 'Verified result'},
        {'type': 'USER_INPUT', 'step_index': 2, 'content': 'Continue the task'},
    ]
    path.write_text('\n'.join(json.dumps(x) for x in records), encoding='utf-8')


def git(repo, *args):
    result = subprocess.run(['git', *args], cwd=repo, capture_output=True, check=True)
    return result.stdout


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir=ROOT / 'tests')
        self.addCleanup(temporary.cleanup)
        self.tmp_path = Path(temporary.name)

    def test_outline(self):
        tmp_path = self.tmp_path
        source = tmp_path / 'sample.py'
        source.write_text('class Example:\n    def run(self, value: int):\n        return value\n', encoding='utf-8')
        output = run('plugins/engineering-outline/scripts/code_outline.py', source)
        assert 'class Example' in output and 'def run' in output and 'L2-L3' in output

    def test_hooks_disabled_do_not_read_stdin(self):
        tmp_path = self.tmp_path
        for relative, enabled, expected in [('extras/hooks/eoq_context_guard.py', 'AGY_EOQ_GUARD_ENABLED', {}), ('extras/hooks/pre_tool_use_guard.py', 'AGY_CMD_GUARD_ENABLED', {'decision': 'allow'})]:
            with self.subTest(relative=relative, enabled=enabled, expected=expected):
                mod = module(relative)
                with patch.dict(os.environ, {enabled: '', 'AGY_EOQ_GUARD_CONFIG': '', 'AGY_CMD_GUARD_CONFIG': ''}), \
                     patch.object(sys, 'argv', ['hook']), \
                     patch.object(sys, 'stdin') as stdin, patch('builtins.print') as emit:
                    stdin.buffer.read.side_effect = AssertionError('disabled hook read stdin')
                    assert mod.main() == 0
                    assert json.loads(emit.call_args.args[0]) == expected


    def test_eoq_hot_cold_lock_unlock_and_compaction(self):
        tmp_path = self.tmp_path
        mod = module(EOQ)
        log = tmp_path / 'transcript.jsonl'
        state = tmp_path / 'state.json'
        payload = {'conversationId': 'example', 'cwd': str(tmp_path), 'transcriptPath': str(log)}
        cfg = dict(mod.DEFAULT_CONFIG, enabled=True)
        transcript(log, 96000, 990)
        first = mod.dispatch(payload, cfg, state, now=1000)
        step = first['injectSteps'][0]['systemMessage']
        assert step['systemMessage'] and step['metadata']['user_markdown']
        assert mod.dispatch(payload, cfg, state, now=1001) == {}
        transcript(log, 96000, 500)
        cold = mod.dispatch(payload, cfg, state, now=1000)
        assert cold['terminationBehavior'] == 'terminate'
        drafts = list((tmp_path / '.agents/checkpoints').glob('cold_rescue_*.md'))
        assert len(drafts) == 1 and 'Verified result' in drafts[0].read_text(encoding='utf-8')
        mod.dispatch(payload, cfg, state, now=1000)
        assert len(list(drafts[0].parent.glob('cold_rescue_*.md'))) == 1
        transcript(log, 181000, 990)
        tool = dict(payload, hookEventName='PreToolUse', toolCall={'name': 'run_command', 'id': 'a'})
        assert mod.dispatch(tool, cfg, state, now=1000)['decision'] == 'force_ask'
        assert mod.dispatch(dict(payload, lastUserInput='!unlock'), cfg, state, now=1000)
        assert mod.dispatch(tool, cfg, state, now=1000)['decision'] == 'allow'
        mod.dispatch(dict(payload, lastUserInput='!lock'), cfg, state, now=1000)
        assert mod.dispatch(tool, cfg, state, now=1000)['decision'] == 'force_ask'
        mod.dispatch(dict(tool, hookEventName='PostToolUse', error='permission denied'), cfg, state, now=1000)
        assert mod.dispatch(tool, cfg, state, now=1000)['decision'] == 'force_ask'
        mod.dispatch(dict(tool, hookEventName='PostToolUse', error=''), cfg, state, now=1000)
        assert mod.dispatch(tool, cfg, state, now=1000)['decision'] == 'allow'
        transcript(log, 10000, 990)
        assert mod.dispatch(payload, cfg, state, now=1000) == {}
        assert json.loads(state.read_text(encoding='utf-8'))['example']['peak'] == 10000
        transcript(log, 96000, 990)
        records = [json.loads(line) for line in log.read_text(encoding='utf-8').splitlines()]
        records[0].update(input_tokens=0, cache_read_tokens=96000)
        log.write_text('\n'.join(json.dumps(r) for r in records), encoding='utf-8')
        assert mod.dispatch(payload, cfg, state, now=1000)['injectSteps']

    def test_eoq_fail_open(self):
        tmp_path = self.tmp_path
        for kind, in [('missing',), ('transcript',), ('state',), ('config',), ('payload',)]:
            with self.subTest(kind=kind):
                log, state, config = (tmp_path / n for n in ['transcript.jsonl', 'state.json', 'config.json'])
                transcript(log, 190000, 1)
                config.write_text('{"enabled":true}', encoding='utf-8')
                if kind == 'missing':
                    log.unlink()
                elif kind == 'transcript':
                    log.write_text('{broken', encoding='utf-8')
                elif kind == 'state':
                    state.write_text('{broken', encoding='utf-8')
                elif kind == 'config':
                    config.write_text('{broken', encoding='utf-8')
                payload = '{broken' if kind == 'payload' else json.dumps({'transcriptPath': str(log), 'cwd': str(tmp_path)})
                output = run(EOQ, payload=payload, env={'AGY_EOQ_GUARD_ENABLED': '1',
                             'AGY_EOQ_GUARD_CONFIG': str(config), 'AGY_EOQ_GUARD_STATE': str(state)})
                assert json.loads(output) == {}


    def test_command_guard(self):
        tmp_path = self.tmp_path
        for command, dangerous in [('git push --force origin main', True), ('GIT reset --hard', True), ('git clean -fd', True), ('DROP TABLE records', True), ('TRUNCATE TABLE records', True), ('rm -rf /', True), ('Clear-Disk -Number 1', True), ('git status --short', False), ('git push --force-with-lease', False), ('git commit -m "reset --hard"', False)]:
            with self.subTest(command=command, dangerous=dangerous):
                output = run(CMD, payload=json.dumps({'toolCall': {'args': {'command': command}}}),
                             env={'AGY_CMD_GUARD_ENABLED': '1', 'AGY_CMD_GUARD_CONFIG': ''})
                assert json.loads(output)['decision'] == ('force_ask' if dangerous else 'allow')


    def test_command_guard_bad_input_and_config(self):
        tmp_path = self.tmp_path
        assert json.loads(run(CMD, payload='invalid', env={'AGY_CMD_GUARD_ENABLED': '1'})) == {'decision': 'allow'}
        config = tmp_path / 'broken.json'
        config.write_text('[]', encoding='utf-8')
        assert json.loads(run(CMD, payload='{}', env={'AGY_CMD_GUARD_ENABLED': '1',
                          'AGY_CMD_GUARD_CONFIG': str(config)})) == {'decision': 'allow'}

    def test_router_is_readonly(self):
        tmp_path = self.tmp_path
        (tmp_path / 'pyproject.toml').write_text('[project]\nname="demo"', encoding='utf-8')
        before = {p.relative_to(tmp_path): p.read_bytes() for p in tmp_path.rglob('*') if p.is_file()}
        result = json.loads(run('extras/router/workspace_plugin_router_readonly.py', '--workspace', tmp_path,
                               '--config', ROOT / 'extras/router/plugin_router_config.example.json', '--format', 'json'))
        assert 'python' in result['stacks'] and '.agents/plugins/engineering-outline' in result['plugins']
        assert before == {p.relative_to(tmp_path): p.read_bytes() for p in tmp_path.rglob('*') if p.is_file()}

    def test_recall_search_and_forty_line_slice(self):
        tmp_path = self.tmp_path
        logdir = tmp_path / 'brain/11111111-1111-1111-1111-111111111111/.system_generated/logs'
        logdir.mkdir(parents=True)
        records = [json.dumps({'type': 'USER_INPUT', 'content': f'target entry {i}', 'step_index': i}) for i in range(70)]
        (logdir / 'transcript.jsonl').write_text('\n'.join(records), encoding='utf-8')
        script = 'extras/session-recall/scripts/recall.py'
        found = run(script, '--root', tmp_path, 'search', 'target', '--session', '11111111')
        assert 'Line 1' in found and 'target entry' in found
        shown = run(script, '--root', tmp_path, 'show', '11111111', '--lines', '1:70')
        assert shown.count('--- [Line ') == 40 and 'target entry 40' not in shown
        around = run(script, '--root', tmp_path, 'show', '11111111', '--around-line', '35', '--context', '20')
        assert around.count('--- [Line ') <= 40

    def test_audit_command_and_git_content_fingerprint(self):
        tmp_path = self.tmp_path
        mod = module(AUDIT)
        repo = tmp_path / 'repo'
        repo.mkdir()
        git(repo, 'init', '-q')
        (repo / 'file.txt').write_text('one', encoding='utf-8')
        first = mod.git_fingerprint(repo)
        (repo / 'file.txt').write_text('two', encoding='utf-8')
        assert first != mod.git_fingerprint(repo)
        config = tmp_path / 'config.toml'
        config.write_text('[mcp_servers."example.tool"]\ncommand="node"', encoding='utf-8')
        args = mod.build_parser().parse_args(['--cwd', str(repo), '--prompt', 'review', '--output', str(tmp_path/'report')])
        command = mod.build_command('codex', args, config)
        assert 'read-only' in command and 'windows.sandbox="unelevated"' in command
        assert 'mcp_servers."example.tool".enabled=false' in command
        assert '-m' not in command

    def test_brief_and_fences(self):
        tmp_path = self.tmp_path
        mod = module(DISPATCH)
        brief = tmp_path / 'BRIEF.md'
        brief.write_text('---\ncwd: .\nallowed_paths:\n  - src/\nlocked_files:\n  - fixed.txt\nmax_added_lines: 2\n---\nImplement one change.\n', encoding='utf-8')
        parsed = mod.parse_brief(brief)
        assert parsed['cwd'] == tmp_path and parsed['max_added_lines'] == 2
        (tmp_path / 'fixed.txt').write_text('locked', encoding='utf-8')
        before = mod.snapshot(tmp_path)
        (tmp_path / 'src').mkdir()
        (tmp_path / 'src/new.py').write_text('try:\n    call()\nexcept Exception:\n    pass\n', encoding='utf-8')
        errors, _ = mod.check_fences(tmp_path, parsed, before)
        assert any('max_added_lines' in e for e in errors) and any('silent' in e for e in errors)
        (tmp_path / 'fixed.txt').write_text('tampered', encoding='utf-8')
        errors, _ = mod.check_fences(tmp_path, parsed, before)
        assert any('locked_files' in e for e in errors) and any('allowed_paths' in e for e in errors)
        for value in ['../escape', '/absolute', 'C:/elsewhere']:
            brief.write_text(f'---\ncwd: .\nallowed_paths:\n  - {value}\n---\nTask\n', encoding='utf-8')
            with self.assertRaises(ValueError):
                mod.parse_brief(brief)

    def test_resume_hard_cutoff(self):
        tmp_path = self.tmp_path
        mod = module(DISPATCH)
        state = {'resume_count': 0, 'turns': 30, 'compacted': False}
        mod.validate_resume(state)
        for change in [{'resume_count': 1}, {'turns': 31}, {'compacted': True}]:
            with self.assertRaises(ValueError):
                mod.validate_resume(dict(state, **change))

    def test_watchdog_and_event_stream(self):
        mod = module(DISPATCH)
        code = ('import json,sys; sys.stdin.read(); '
                'print(json.dumps({"type":"thread.started","thread_id":"test-session"}),flush=True); '
                'print(json.dumps({"type":"item.completed","item":{"type":"context_compaction"}}),flush=True); '
                'print(json.dumps({"type":"turn.completed"}),flush=True)')
        result = mod.run_live([sys.executable, '-u', '-c', code], 'prompt', self.tmp_path,
                              self.tmp_path, 5, 10)
        assert result == {'returncode': 0, 'session_id': 'test-session', 'turns': 1, 'compacted': True}
        result = mod.run_live([sys.executable, '-u', '-c', 'import time; time.sleep(10)'], '',
                              self.tmp_path, self.tmp_path, 0.2, 5)
        assert result['returncode'] == 124

    def test_runner_executes_build_review_and_resume_once(self):
        mod = module(DISPATCH)
        repo = self.tmp_path / 'project'
        repo.mkdir()
        brief = self.tmp_path / 'BRIEF.md'
        brief.write_text('---\ncwd: project\nallowed_paths:\n  - result.txt\n---\nWrite one line.\n', encoding='utf-8')
        output = self.tmp_path / 'reports'
        child = ('import json,sys; from pathlib import Path; sys.stdin.read(); '
                 'review=sys.argv[2]=="True"; '
                 'Path(sys.argv[1]).write_text("VERDICT: PASS" if review else "Built",encoding="utf-8"); '
                 'None if review else Path("result.txt").write_text("done\\n",encoding="utf-8"); '
                 'print(json.dumps({"type":"thread.started","thread_id":"test-session"})); '
                 'print(json.dumps({"type":"turn.completed"}))')
        def command(binary, cwd, target, **kwargs):
            return [sys.executable, '-u', '-c', child, str(target), str(kwargs.get('review', False))]
        args = ['--brief', str(brief), '--output-dir', str(output)]
        with patch.dict(os.environ, {'CODEX_CLI_PATH': sys.executable}), \
             patch.object(mod, 'build_command', side_effect=command), patch('builtins.print'):
            assert mod.main(args) == 0
            assert (output / 'review/response.md').read_text(encoding='utf-8') == 'VERDICT: PASS'
            assert mod.main(args + ['--resume']) == 0
            with self.assertRaises(ValueError):
                mod.main(args + ['--resume'])
        state = json.loads((output / 'result.json').read_text(encoding='utf-8'))
        assert state['resume_count'] == 1 and state['turns'] == 2

    def test_config_only_opt_in_and_emergency_stop(self):
        log = self.tmp_path / 'transcript.jsonl'
        import time
        transcript(log, 96000, time.time())
        config = self.tmp_path / 'guard.json'
        config.write_text('{"enabled":true}', encoding='utf-8')
        eoq_env = {'AGY_EOQ_GUARD_ENABLED': '', 'AGY_EOQ_GUARD_CONFIG': str(config),
                   'AGY_EOQ_GUARD_STATE': str(self.tmp_path / 'state.json')}
        cmd_env = {'AGY_CMD_GUARD_ENABLED': '', 'AGY_CMD_GUARD_CONFIG': str(config)}
        output = run(EOQ, payload=json.dumps({'transcriptPath': str(log), 'cwd': str(self.tmp_path)}), env=eoq_env)
        assert json.loads(output)['injectSteps']
        output = run(CMD, payload=json.dumps({'tool_input': {'command': 'git push --force'}}), env=cmd_env)
        assert json.loads(output)['decision'] == 'force_ask'
        config.write_text('{"enabled":true,"emergency_stop":true}', encoding='utf-8')
        assert json.loads(run(EOQ, payload='invalid', env=eoq_env)) == {}
        assert json.loads(run(CMD, payload='invalid', env=cmd_env)) == {'decision': 'allow'}
