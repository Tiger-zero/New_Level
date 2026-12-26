"""Keep the test selection and both exit statuses visible to GitHub Actions."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class ProjectRunnerTest(unittest.TestCase):
    def run_checks(self, tier='full', backend=True, fail=''):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        stub = directory / 'stub'
        stub.write_text(r'''#!/usr/bin/env bash
set -eu
cd "$RUNNER_TEMP"
name=${0##*/}
echo "$name $*" >> calls
if [[ $name == docker ]]; then
  [[ $* == "build --target pgclient --output type=local,dest=$RUNNER_TEMP/pg-client ." ]]
  mkdir -p pg-client/bin
  for tool in pg_dump pg_restore; do
    printf '#!/bin/sh\necho "(PostgreSQL) 18.7 matching"\n' > "pg-client/bin/$tool"
    chmod +x "pg-client/bin/$tool"
  done
elif [[ $name == go ]]; then
  [[ $(command -v pg_dump) == "$RUNNER_TEMP/pg-client/pg_dump" ]]
fi
if [[ $BACKEND == true && ( $name == docker || $name == npm ) ]]; then
  touch "$name.started"
  for i in {1..100}; do
    if [[ -e docker.started && -e npm.started ]]; then break; fi
    sleep 0.02
  done
  [[ -e docker.started && -e npm.started ]]
fi
[[ "$name $*" != "$FAIL" ]]
''')
        stub.chmod(0o755)
        for name in ('docker', 'go', 'npm', 'node', 'google-chrome'):
            (directory / name).symlink_to(stub)
        env = dict(os.environ, BACKEND=str(backend).lower(), TIER=tier, RUNNER_TEMP=str(directory),
                   TEST_DATABASE_URL='test', FAIL=fail, PATH=f"{directory}:{os.environ['PATH']}")
        result = subprocess.run(['.github/scripts/test-project.sh'], env=env, timeout=10,
                                capture_output=True, text=True)
        calls = (directory / 'calls').read_text().splitlines()
        self.assertEqual(result.returncode, int(bool(fail)), result.stderr)
        return calls

    def test_selection(self):
        go = ['go mod verify', 'go vet ./...', 'go test -count=1 ./...']
        web = ['npm run build', 'node tests/e2e/backup-ui.mjs', 'node tests/e2e/editor-input.mjs',
               'node tests/e2e/writing-tools.mjs']
        for tier, backend in [('full', True), ('unit', True), ('unit', False), ('ui', False), ('editor', True)]:
            with self.subTest(tier=tier, backend=backend):
                calls = self.run_checks(tier, backend)
                self.assertEqual(any(c.startswith('docker ') for c in calls), backend)
                self.assertEqual([c for c in calls if c.startswith('go ')], go if backend else [])
                self.assertEqual([c for c in calls if c.startswith(('node ', 'npm run'))],
                                 web if tier != 'unit' else [])
                self.assertEqual(sum(c.startswith('npm ci ') for c in calls), 2)
                self.assertIn('npm test --prefix collaboration', calls)
                self.assertIn('npm test', calls)

    def test_failures_are_not_hidden_by_the_other_process(self):
        for command, other in [('go vet ./...', 'node tests/e2e/writing-tools.mjs'),
                               ('npm test --prefix collaboration', 'go test -count=1 ./...')]:
            self.assertIn(other, self.run_checks(fail=command))
