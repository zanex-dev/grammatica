#!/usr/bin/env python3
"""Recommend project plugins and on-demand MCPs without changing configuration."""
import argparse
import json
from pathlib import Path


def recommend(workspace, config):
    stacks, plugins, mcps = [], set(), set()
    for rule in config['rules']:
        if any((workspace / marker).exists() for marker in rule['markers']):
            stacks.append(rule['stack'])
            plugins.update('.agents/plugins/' + name for name in rule.get('plugins', []))
            mcps.update(rule.get('mcps', []))
    return {'workspace': str(workspace), 'stacks': stacks, 'plugins': sorted(plugins),
            'resident_mcps': config.get('resident_mcps', []), 'on_demand_mcps': sorted(mcps)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workspace', required=True, type=Path)
    parser.add_argument('--config', type=Path, default=Path(__file__).with_name('plugin_router_config.example.json'))
    parser.add_argument('--format', choices=['markdown', 'json'], default='markdown')
    args = parser.parse_args()
    workspace = args.workspace.resolve(strict=True)
    if not workspace.is_dir():
        parser.error('--workspace must be a directory')
    config = json.loads(args.config.read_text(encoding='utf-8'))
    result = recommend(workspace, config)
    if args.format == 'json':
        print(json.dumps(result, indent=2))
    else:
        print(f'# Workspace recommendations\n\nWorkspace: {workspace}\n')
        for key in ['stacks', 'plugins', 'resident_mcps', 'on_demand_mcps']:
            print(f'- {key}: {", ".join(result[key]) or "(none)"}')
        print('\nReview and install selected plugins at project scope. No files were changed.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
