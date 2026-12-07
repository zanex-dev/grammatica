---
brief_id: example-change
cwd: ../../example-project
allowed_paths:
  - src/example.py
  - tests/test_example.py
locked_files:
  - pyproject.toml
max_added_lines: 100
max_new_files: 1
verify_commands:
  - python -m unittest discover -s tests -p test_example.py -v
---
# One bounded change

Implement the requested behavior in `src/example.py` and demonstrate its boundary
conditions in `tests/test_example.py`. Read the callers before editing. Preserve
unrelated code and configuration. Report the actual verification exit codes.

Replace the example workspace and file names before running this brief.
