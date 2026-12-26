"""Exercise the shared runner's process and receipt boundaries without Docker."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


class BrowserRunnerTest(unittest.TestCase):
    def simulate(self, fault=''):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        scripts = root / '.github/scripts'
        scripts.mkdir(parents=True)
        (root / 'scripts').mkdir()
        shutil.copy('scripts/browser_suites.py', root / 'scripts')
        runner = shutil.copy('.github/scripts/browser-tests.sh', scripts)
        receipt = root / 'tested/amd64/tested.json'
        receipt.parent.mkdir(parents=True)
        original = json.dumps({'arch': 'amd64', 'digests': {
            name: 'sha256:' + 'a' * 64 for name in ('app', 'postgres', 'collaboration')}})
        receipt.write_text(original)
        docker = root / 'docker'
        docker.write_text('#!/bin/sh\nif test -f "$RUNNER_TEMP/changed"; then echo wrong; else echo images; fi\n')
        docker.chmod(0o755)
        smoke = scripts / 'smoke.sh'
        smoke.write_text(r'''#!/usr/bin/env bash
set -eu
cd "$RUNNER_TEMP"
# A serial invocation cannot pass this barrier.
touch "$THINKFLOW_SUITE.ready"
for i in {1..100}; do
  if [[ -f core.ready && -f features.ready ]]; then break; fi
  sleep 0.02
done
[[ -f core.ready && -f features.ready ]]
echo "$THINKFLOW_SUITE" >> "$GITHUB_STEP_SUMMARY"
echo "Starting $THINKFLOW_SUITE"
if [[ $THINKFLOW_SUITE == core ]]; then
  echo realtime > "$THINKFLOW_PASSED_SUITES"
else
  echo save-safety > "$THINKFLOW_PASSED_SUITES"
  case "$FAULT" in
    skip) : > "$THINKFLOW_PASSED_SUITES" ;;
    image) touch changed ;;
    receipt) echo changed > tested/amd64/tested.json ;;
  esac
fi
touch "$THINKFLOW_SUITE.done"
[[ $FAULT != "$THINKFLOW_SUITE" ]]
''')
        smoke.chmod(0o755)
        summary = root / 'summary'
        env = dict(os.environ, RUNNER_TEMP=str(root), PATH=str(root) + os.pathsep + os.environ['PATH'],
                   GITHUB_STEP_SUMMARY=str(summary), CHROMIUM_PATH='chromium', FAULT=fault,
                   THINKFLOW_BROWSER_SUITES='realtime save-safety')
        result = subprocess.run([runner, 'app', 'db', 'collaboration'], env=env,
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode == 0, not fault, result.stderr)
        self.assertEqual(summary.read_text().split(), ['core', 'features'])
        for group in ('core', 'features'):
            self.assertTrue((root / (group + '.done')).is_file())
            output = root / ('receipt-' + group) / 'tested.json'
            if fault:
                self.assertFalse(output.exists())
            else:
                self.assertEqual(output.read_text(), original)

    def test_both_projects_must_finish_on_the_prepared_images(self):
        for fault in ('', 'core', 'features', 'skip', 'image', 'receipt'):
            with self.subTest(fault=fault):
                self.simulate(fault)
