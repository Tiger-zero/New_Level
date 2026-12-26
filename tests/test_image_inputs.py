"""Image-specific Git history and floating base dependency checks."""
import json
import unittest
from unittest.mock import patch

from scripts import image_inputs as inputs


class InputTest(unittest.TestCase):
    @patch.object(inputs.subprocess, 'run')
    def test_image_boundaries(self, git):
        git.return_value.returncode = 0
        cases = {
            'app': ['main.go', 'server/pages.go', 'migrations/004.sql', 'go.sum', 'web/Editor.tsx',
                    'index.html', 'public/sw.js', 'package-lock.json', 'tsconfig.json', 'vite.config.ts',
                    'Dockerfile', '.dockerignore', '.github/workflows/dockerhub.yml',
                    'scripts/image_inputs.py', 'scripts/publish_image.py', 'scripts/verified_oci.py'],
            'postgres': ['deploy/postgres/Dockerfile', 'deploy/postgres/10-application.sql',
                         'deploy/postgres/healthcheck.sh'],
            'collaboration': ['collaboration/server.mjs', 'collaboration/package-lock.json',
                              'collaboration/.dockerignore', 'collaboration/Dockerfile'],
            None: ['scripts/ci_summary.py', 'scripts/build_summary.py', 'docs/example.png', 'README.md', 'server/backup_test.go', 'tests/e2e/workspace.mjs',
                   'collaboration/server.test.mjs', 'deploy/postgres/README.md'],
        }
        for wanted, paths in cases.items():
            for path in paths:
                git.return_value.stdout = path.encode() + b'\0'
                for service in inputs.CONTEXTS:
                    with self.subTest(path=path, service=service):
                        self.assertEqual(inputs.changed(service, 'a' * 40), service == wanted)

    @patch.object(inputs.subprocess, 'run')
    def test_removal_and_missing_baseline(self, git):
        git.return_value.returncode = 0
        git.return_value.stdout = b'collaboration/old.mjs\0docs/renamed.md\0'
        self.assertTrue(inputs.changed('collaboration', 'b' * 40))
        self.assertEqual(git.call_args.args[0], ['git', 'diff', '--name-only', '--no-renames', '-z',
                                                'b' * 40, 'HEAD', '--'])
        git.return_value.returncode = 128
        git.return_value.stdout = b''
        self.assertTrue(inputs.changed('app', 'b' * 40))
        self.assertTrue(inputs.changed('app', ''))

    @patch.object(inputs, '_digest', return_value='sha256:' + '1' * 64)
    def test_floating_and_pinned_bases(self, digest):
        self.assertEqual(inputs.base_fingerprint('postgres'), '')
        self.assertTrue(inputs.compatible_legacy_base('postgres', {}, 'org/repo'))
        digest.assert_not_called()
        self.assertFalse(inputs.compatible_legacy_base('app', {}, 'org/repo'))
        app = inputs.base_fingerprint('app')
        self.assertEqual({call.args[0] for call in digest.call_args_list},
                         {'debian:bookworm-slim', 'golang:1.26-alpine', 'node:24-bookworm-slim'})
        digest.return_value = 'sha256:' + '2' * 64
        self.assertNotEqual(app, inputs.base_fingerprint('app'))

    @patch.object(inputs, '_digest', return_value='sha256:' + 'a' * 64)
    @patch.object(inputs.subprocess, 'check_output')
    def test_legacy_node_layers_match_both_architectures(self, crane, digest):
        manifest = {'manifests': [{'platform': {'os': 'linux', 'architecture': arch}, 'digest': arch}
                                  for arch in ('amd64', 'arm64')]}

        def layers(*values):
            return json.dumps({'layers': [{'digest': v} for v in values]})

        def compatible():
            return inputs.compatible_legacy_base('collaboration', manifest, 'org/repo')

        crane.side_effect = [layers('x'), layers('x', 'app'), layers('y'), layers('y', 'app')]
        self.assertTrue(compatible())
        self.assertEqual(crane.call_args_list[0].args[0][-1], 'node:24-bookworm-slim@' + digest.return_value)
        crane.side_effect = [layers('x'), layers('x', 'app'), layers('y'), layers('old', 'app')]
        self.assertFalse(compatible())
        manifest['manifests'].pop()
        crane.side_effect = [layers('x'), layers('x', 'app')]
        self.assertFalse(compatible())
