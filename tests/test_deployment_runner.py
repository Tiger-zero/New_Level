"""Verify that the deployment lanes overlap and both finish before release."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class DeploymentRunnerTest(unittest.TestCase):
    def simulate(self, tier, first, second, trigger='timer', retention='0', fail=''):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        node = root / 'node'
        node.write_text(r'''#!/usr/bin/env bash
set -eu
name=${1##*/}
name=${name%.mjs}
if [[ $name == postgres-init ]]; then
  [[ $# == 2 && $2 == test-postgres ]]
else
  [[ $# == 1 ]]
fi
cd "$WORK"
# A serial run or a barrier before the timer checks will fail here.
if [[ $name == "$FIRST" || $name == "$SECOND" ]]; then
  touch "$name.started"
  for i in {1..100}; do
    if [[ -f $FIRST.started && -f $SECOND.started ]]; then break; fi
    sleep 0.02
  done
  [[ -f $FIRST.started && -f $SECOND.started ]]
fi
echo "$name $E2E_BACKUP_TRIGGER $E2E_WAIT_RETENTION" >> calls
[[ $name != "$FAIL" ]]
''')
        node.chmod(0o755)
        env = dict(os.environ, WORK=str(root), PATH=str(root) + os.pathsep + os.environ['PATH'],
                   FIRST=first, SECOND=second, FAIL=fail, THINKFLOW_POSTGRES_IMAGE='test-postgres',
                   E2E_BACKUP_TRIGGER=trigger, E2E_WAIT_RETENTION=retention, GITHUB_STEP_SUMMARY=str(root / 'summary'))
        result = subprocess.run(['.github/scripts/deployment-tests.sh', tier], env=env, timeout=10,
                                text=True, capture_output=True)
        self.assertEqual(result.returncode, int(bool(fail)), result.stderr)
        suites = ['nas-compose', 'restored-draft', 'restore-compose']
        if tier == 'full':
            suites += ['postgres-init', 'nas-permissions', 'backup-compose', 'backup-concurrency']
        self.assertCountEqual((root / 'calls').read_text().splitlines(),
                              [f'{name} {trigger} {retention}' for name in suites])
        recorded = [s.split()[1] for s in (root / 'summary').read_text().splitlines() if s.endswith('s |')]
        self.assertCountEqual(recorded, [s for s in suites if s != fail])

    def test_long_drills_start_together(self):
        self.simulate('editor', 'restored-draft', 'nas-compose')
        self.simulate('full', 'backup-compose', 'postgres-init')
        self.simulate('full', 'backup-compose', 'restored-draft', trigger='cli')
        self.simulate('full', 'backup-compose', 'nas-compose', retention='1')

    def test_failure_at_end_of_either_retention_lane_blocks_release(self):
        for name in ('nas-permissions', 'backup-concurrency'):
            with self.subTest(name=name):
                self.simulate('full', 'backup-compose', 'nas-compose', retention='1', fail=name)
