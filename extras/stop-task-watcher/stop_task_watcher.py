#!/usr/bin/env python3
"""Opt-in Stop receipts; text-only reads and a local SQLite outbox, Python 3.12+."""
import hashlib
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time


MEDIA_DIRS = {'pictures', 'videos', 'music', 'desktop', 'downloads', 'documents'}
CARD_PATH = re.compile(r'\.agents/tasks/[^/]+/T\d+\.md')
STATUS = re.compile(r'^Status:\s*(completed|interrupted|running|pending)\s*$', re.I | re.M)
EARLY_REASONS = {'ERROR', 'USER_CANCELED', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS',
                 'MAX_TOKEN_BUDGET_EXCEEDED', 'TERMINAL_CUSTOM_HOOK'}


def read_slice(path, roots, *, transcript=False):
    """Validate resolved paths before opening; never enumerate a directory."""
    path = Path(path)
    if any(part.casefold() in MEDIA_DIRS for part in path.parts):
        return ''
    path = path.resolve()
    roots = [Path(root).resolve() for root in roots]
    if any(part.casefold() in MEDIA_DIRS for part in path.parts):
        return ''
    allowed = [root for root in roots if path.is_relative_to(root)]
    if not allowed:
        return ''
    if transcript:
        if path.name != 'transcript.jsonl':
            return ''
    elif not any(CARD_PATH.fullmatch(path.relative_to(root).as_posix()) for root in allowed):
        return ''
    with path.open('rb') as stream:
        offset = max(0, stream.seek(0, 2) - 16384) if transcript else 0
        stream.seek(offset)
        raw = stream.read(16384 if transcript else 8192)
    if offset:
        raw = raw.partition(b'\n')[2]
    return '' if b'\0' in raw else raw.decode('utf-8')


def dispatch(payload, cfg, *, notify=None):
    """Persist a sanitized receipt; an optional callback runs only after commit."""
    if cfg.get('enabled') is not True or payload.get('hookEventName') != 'Stop':
        return None
    workspace = Path(cfg['workspace']).resolve()
    if not payload.get('cwd') or Path(payload['cwd']).resolve() != workspace:
        return None
    reason = payload.get('terminationReason')
    if reason == 'NO_TOOL_CALL' and payload.get('fullyIdle') is not True:
        return None
    states = []
    cards = cfg.get('task_files', [])
    if not isinstance(cards, list):
        raise ValueError('task_files must be a list')
    for card in cards:
        if not isinstance(card, str) or not CARD_PATH.fullmatch(card):
            raise ValueError('task_files must name .agents/tasks/<pack>/T<number>.md')
        match = STATUS.search(read_slice(workspace / card, [workspace]))
        states.append(match.group(1).lower() if match else 'unknown')
    source = 'task' if states else 'stop'
    if not states and payload.get('transcriptPath'):
        roots = cfg.get('transcript_roots', [])
        if not isinstance(roots, list):
            raise ValueError('transcript_roots must be a list')
        text = read_slice(payload['transcriptPath'], [workspace / root for root in roots], transcript=True)
        records = [json.loads(line) for line in text.splitlines() if line.strip()]
        last = next((r for r in reversed(records) if r.get('type') == 'PLANNER_RESPONSE'), {})
        match = STATUS.search(last.get('content', ''))
        if match:
            states = [match.group(1).lower()]
            source = 'transcript'
    if reason in EARLY_REASONS or payload.get('error') or any(s in {'interrupted', 'running', 'pending'} for s in states):
        status = 'interrupted'
    elif reason in {'NO_TOOL_CALL', 'TERMINAL_STEP_TYPE', 'INJECTED_RESPONSE'} and states and all(s == 'completed' for s in states) and payload.get('fullyIdle') is True:
        status = 'completed'
    else:
        status = 'stopped'
    identity = json.dumps([str(workspace), payload['conversationId'], payload.get('executionNum'), cards, status])
    event = {'event_id': hashlib.sha256(identity.encode()).hexdigest(), 'status': status,
             'source': source, 'summary': {'completed': 'Task completed',
                 'interrupted': 'Task stopped early', 'stopped': 'Execution stopped; verify task'}[status]}
    database = (workspace / cfg['db_path']).resolve()
    if not database.is_relative_to(workspace) or any(part.casefold() in MEDIA_DIRS for part in database.parts):
        raise ValueError('db_path must stay inside the workspace and outside media directories')
    database.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(database, timeout=0.1)) as db, db:
        db.execute('CREATE TABLE IF NOT EXISTS watch_outbox ('
                   'event_id TEXT PRIMARY KEY, created_at REAL NOT NULL, status TEXT NOT NULL, '
                   'source TEXT NOT NULL, summary TEXT NOT NULL, sent_at REAL)')
        inserted = db.execute('INSERT OR IGNORE INTO watch_outbox '
                              '(event_id, created_at, status, source, summary) VALUES (?, ?, ?, ?, ?)',
                              (event['event_id'], time.time(), status, source, event['summary'])).rowcount
    if not inserted:
        return None
    if notify is not None:
        notify(event)
    return event


def main():
    config_path = os.environ.get('AGY_STOP_WATCHER_CONFIG')
    try:
        if config_path:
            cfg = json.loads(Path(config_path).read_text(encoding='utf-8'))
            if not isinstance(cfg, dict):
                raise ValueError('configuration must be an object')
            if cfg.get('enabled') is True:
                payload = json.loads(sys.stdin.buffer.read())
                if not isinstance(payload, dict):
                    raise ValueError('Stop payload must be an object')
                dispatch(payload, cfg)
    except Exception as exc:
        # The process boundary reports faults without exposing input text or paths.
        print(f'stop watcher fail-open: {type(exc).__name__}', file=sys.stderr)
    print('{"decision":"stop"}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
