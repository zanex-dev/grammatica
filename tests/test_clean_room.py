"""Public text must contain no machine-specific identifiers or private endpoints."""
import os
import unittest
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
FORBIDDEN = [
    'sha' + 'na', 'Python' + '315', r'zan' + r'ex(?!-dev\b)', 'tav' + 'ern',
    'agent-' + 'blindfold', 'acerola' + '_orion', 'acerola' + '-orion',
    'shino' + 'bu', 'ra' + 'sen', 'rei' + 'ji',
    'kiss' + '-shot', 'jizai' + 'hou', r'C:' + r'\\Users\\',
    'gpt-6.' + '1-sol', 'gpt-6-' + 'astra', 'agyrun://' + 'eoq',
    'workflow' + '_vault', r'hub_' + r'[^\s/\\]*\.json',
    'gemini-4-hy' + 'drogen', 'hy' + 'drogen', 'router-' + 'tier', 'p3_' + '5h', 'p3_' + 'weekly',
    'SetCloud' + 'CodeURL', 'cloudcode-' + 'pa', r'state' + r'\.vscdb',
]


class CleanRoomTests(unittest.TestCase):
    def test_public_text_is_clean(self):
        violations = []
        pattern = re.compile('|'.join(FORBIDDEN), re.I)
        for folder, dirs, files in os.walk(ROOT):
            dirs[:] = [d for d in dirs if d not in {
                '.git', '_versions', '__pycache__', '.pytest_cache', 'node_modules', '.runtime', '_out',
            }]
            for name in files:
                path = Path(folder) / name
                raw = path.read_bytes()
                if b'\0' in raw:
                    continue
                text = raw.decode('utf-8-sig')
                for number, line in enumerate(text.splitlines(), 1):
                    if pattern.search(line) or chr(0xfffd) in line or '?' * 3 in line:
                        violations.append(f'{path.relative_to(ROOT)}:{number}')
        assert not violations, '\n'.join(violations)
