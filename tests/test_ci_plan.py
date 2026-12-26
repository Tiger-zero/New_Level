"""Protect the release boundary and the cost of each CI tier."""
from dataclasses import replace
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts.browser_suites import SUITES, select
from scripts.ci_plan import FOCUSED, Plan, changes, classify, comments_only, plan, should_publish, with_images


class SelectionTest(unittest.TestCase):
    def test_no_image_work(self):
        for path, tier in {
            'README.md': 'docs', 'docs/screenshot.png': 'docs',
            'scripts/check_compose.py': 'compose', 'tests/test_compose.py': 'compose',
            'docs/nas/docker-compose.yml': 'compose', 'tests/editor.test.mjs': 'unit',
            'scripts/ci_summary.py': 'unit', 'scripts/build_summary.py': 'unit', 'tests/test_ci_summary.py': 'unit',
            'tests/test_publish_image.py': 'unit', 'server/backup_test.go': 'unit',
            'collaboration/server.test.mjs': 'unit', 'tests/e2e/editor-input.mjs': 'browser',
        }.items():
            with self.subTest(path=path):
                self.assertEqual(classify([path]), Plan(tier, compose_tests=tier == 'compose',
                                                        backend=path.endswith('_test.go')))

    def test_comment_vs_template_change(self):
        source = Path('compose.yaml').read_text()
        notes = '# NAS\n' + source.replace('# 必填', '# 请填写')
        self.assertTrue(comments_only(source, notes))
        self.assertFalse(comments_only(source, source.replace('${PUID-1000}', '1000')))
        # The content of a scalar can look exactly like a comment.
        old = 'services:\n  app:\n    image: app\n    command: "echo # hi"\n'
        self.assertFalse(comments_only(old, old.replace('hi', 'hello')))
        self.assertEqual(classify(['compose.yaml'], comments=True), Plan('compose', compose_tests=True, backend=False))
        self.assertEqual(classify(['compose.yaml']), Plan('full', publish=True, compose_tests=True, timer=True))
        self.assertEqual(classify(['compose.yaml', 'web/Search.tsx'], comments=True),
                         replace(classify(['web/Search.tsx']), compose_tests=True))

    def test_mixed_changes_only_raise_the_tier(self):
        self.assertEqual(classify(['web/workspace.css', 'docs/nas.md']), Plan('ui', publish=True, backend=False))
        for path in ('web/Editor.tsx', 'web/editor/schema.ts', 'web/data.ts', 'web/live.tsx',
                     'web/Workspace.tsx', 'web/OfflineLibrary.tsx', 'public/sw.js'):
            self.assertEqual(classify([path, 'web/workspace.css']), Plan('editor', publish=True, backend=False))
        for path in ('server/pages.go', 'collaboration/document.mjs', 'go.sum', 'package-lock.json', '.github/scripts/plan-checks.sh',
                     'web/Backups.tsx', '.github/scripts/smoke.sh', 'scripts/browser_suites.py',
                     '.github/scripts/browser-tests.sh', '.github/scripts/verify-deps.mjs', '.github/scripts/test-project.sh'):
            self.assertEqual(classify(['web/Editor.tsx', path, 'web/Search.tsx']), Plan('full', publish=True))

    def test_module_selection_and_backend_gate(self):
        ui = classify(['web/MindMap.tsx', 'web/mind-map.css', 'docs/nas.md'])
        self.assertEqual(ui, Plan('ui', publish=True, backend=False,
                                  suites='mind-map outline-ui realtime save-safety share-preview workspace'))
        self.assertEqual(classify(['web/MindMap.tsx', 'tests/mind-map.test.mjs']), ui)
        mixed = classify(['server/planner.go', 'web/editor/FootnoteDialog.tsx'])
        self.assertEqual(mixed.tier, 'editor')
        self.assertTrue(mixed.backend)
        self.assertTrue({'planner', 'task-planning', 'footnotes', 'exchange'} <= set(mixed.suites.split()))
        self.assertEqual(classify(['server/search.go']).tier, 'editor')
        self.assertTrue(classify(['web/Search.tsx', 'server/search_test.go']).backend)
        self.assertEqual(classify(['web/unlisted.tsx', 'web/MindMap.tsx']).suites, '*')
        self.assertEqual(classify(['web/MindMap.tsx', 'server/auth.go']), Plan('full', publish=True))

    def test_browser_groups_cover_each_scenario_once(self):
        all_tests = [test for group in ('core', 'features') for test in select(group)]
        self.assertEqual(len(all_tests), len(set(all_tests)))
        self.assertGreaterEqual(len(all_tests), 26)
        for name in all_tests:
            self.assertTrue(Path(f'tests/e2e/{name}.mjs').is_file(), name)
        for path in FOCUSED:
            with self.subTest(path=path):
                checks = classify([path])
                self.assertEqual(checks.backend, path.startswith('server/'))
                self.assertTrue(checks.publish)
                selected = [test for group in SUITES for test in select(group, checks.suites)]
                self.assertCountEqual(checks.suites.split(), selected)
                self.assertTrue({'workspace', 'save-safety', 'realtime', 'share-preview'} <= set(selected))
        for group, names in [('unknown', '*'), ('core', ''), ('core', 'save-safety'),
                             ('features', 'save-safety missing'), ('features', 'save-safety save-safety')]:
            with self.assertRaises(ValueError):
                select(group, names)

    def test_companion_rebuild_escalates_image_checks(self):
        ui = classify(['web/Theme.tsx'])
        images = {name: {'digest': 'fixed'} for name in ('postgres', 'collaboration')}
        self.assertEqual(with_images(ui, {'images': images}), ui)
        for name in images:
            rebuilt = {'images': {**images, name: {'digest': ''}}}
            self.assertEqual(with_images(ui, rebuilt), Plan('full', publish=True))
            self.assertEqual(with_images(plan('schedule', {}), rebuilt), plan('schedule', {}))
        with self.assertRaises(KeyError):
            with_images(ui, {})
        for path in ('docs/notes.md', 'tests/test_ci_plan.py', 'tests/e2e/backup-ui.mjs'):
            checks = classify([path])
            self.assertEqual(with_images(checks, {}), checks)

    def test_plan_steps_preserve_event_and_image_decisions(self):
        with tempfile.TemporaryDirectory() as directory:
            payload, output, summary = [Path(directory) / key for key in ('event', 'output', 'summary')]
            payload.write_text(json.dumps({'inputs': {'mode': 'ui'}, 'repository': {'default_branch': 'main'}}))
            env = {**os.environ, 'GITHUB_EVENT_NAME': 'workflow_dispatch', 'GITHUB_EVENT_PATH': str(payload),
                   'GITHUB_REF': 'refs/heads/main', 'GITHUB_OUTPUT': str(output), 'GITHUB_STEP_SUMMARY': str(summary)}
            cmd = [sys.executable, '-m', 'scripts.ci_plan']
            subprocess.run(cmd, env=env, capture_output=True, check=True)
            initial = dict(line.split('=', 1) for line in output.read_text().splitlines())
            self.assertFalse(summary.exists())
            self.assertEqual(initial['tier'], 'ui')
            self.assertEqual(initial['backend'], 'false')
            output.write_text('')
            env['SELECTION'] = initial['selection']
            env['IMAGE_PLAN'] = json.dumps({'images': {'postgres': {'digest': 'fixed'}, 'collaboration': {'digest': ''}}})
            subprocess.run(cmd + ['--with-images'], env=env, capture_output=True, check=True)
            final = dict(line.split('=', 1) for line in output.read_text().splitlines())
            self.assertEqual(final['tier'], 'full')
            self.assertEqual(final['publish'], 'false')
            self.assertEqual(final['backend'], 'true')
            self.assertIn('tier=full', summary.read_text())

    def test_scheduler_paths_use_real_timer(self):
        for path in ('server/backup_jobs.go', 'main.go', 'server/app.go', 'server/command.go',
                     '.github/scripts/deployment-tests.sh', '.github/workflows/dockerhub.yml',
                     'deploy/postgres/Dockerfile', 'migrations/004.sql', 'Dockerfile'):
            self.assertEqual(classify([path]), Plan('full', publish=True, timer=True))
        self.assertTrue(classify(['server/retention.go']).retention)

    def test_deployment_tests_and_unknown_paths_do_not_release(self):
        self.assertEqual(classify(['tests/e2e/backup-compose.mjs']), Plan('full', timer=True))
        self.assertEqual(classify(['tests/e2e/realtime.mjs']), Plan('full'))
        self.assertEqual(classify(['unfamiliar']), Plan('full'))

    @patch('scripts.ci_plan.subprocess.check_output')
    def test_diff_includes_deletions_and_newlines(self, git):
        git.return_value = b'server/removed.go\x00docs/new\nname.md\x00'
        self.assertEqual(changes('a' * 40), Plan('full', publish=True))
        git.assert_called_once_with(['git', 'diff', '--name-only', '--no-renames', '-z', 'a' * 40, 'HEAD', '--'])

    @patch('scripts.ci_plan.changes')
    def test_event_base_and_fail_closed(self, diff):
        plan('pull_request', {'pull_request': {'base': {'sha': 'base'}}})
        diff.assert_called_with('base')
        diff.side_effect = subprocess.CalledProcessError(128, 'git')
        with patch('builtins.print'):
            self.assertEqual(plan('push', {'before': 'previous'}),
                             Plan('full', compose_tests=True, timer=True, retention=True))
        diff.assert_called_with('previous')

    @patch('scripts.ci_plan.subprocess.check_output')
    @patch('scripts.ci_plan.changes')
    def test_failed_push_cannot_bypass_deployment_checks(self, diff, git):
        base, last = 'a' * 40, 'b' * 40
        ui = classify(['web/Theme.tsx'])
        for path in ('deploy/postgres/entrypoint.sh', 'server/backup_jobs.go',
                     'collaboration/server.mjs', 'web/Editor.tsx', 'server/retention.go'):
            pending = classify([path, 'web/Theme.tsx'])
            diff.side_effect = [ui, pending]
            git.side_effect = ['v0.0.16', last]
            self.assertEqual(plan('push', {'before': base}), pending)
            diff.assert_called_with(last)
        diff.side_effect = [ui, Plan('docs')]
        git.side_effect = ['v0.0.16', base]
        self.assertEqual(plan('push', {'before': base}), ui)
        self.assertEqual(plan('push', {'before': base}), Plan('docs'))

    @patch('scripts.ci_plan.subprocess.check_output')
    @patch('scripts.ci_plan.changes')
    def test_pending_modules_are_combined_even_if_paths_were_reverted(self, diff, git):
        base, last = 'a' * 40, 'b' * 40
        diff.side_effect = [classify(['web/MindMap.tsx']), classify(['server/search.go'])]
        git.side_effect = ['v0.0.16', last]
        self.assertEqual(plan('push', {'before': base}), classify(['web/MindMap.tsx', 'server/search.go']))

    def test_scheduled_and_manual_runs(self):
        weekly = Plan('full', compose_tests=True, timer=True, retention=True)
        self.assertEqual(plan('schedule', {}), weekly)
        self.assertEqual(plan('workflow_dispatch', {'inputs': {'mode': 'full'}}), weekly)
        for mode in ('ui', 'editor'):
            self.assertEqual(plan('workflow_dispatch', {'inputs': {'mode': mode}}), Plan(mode, backend=False))
        release = plan('workflow_dispatch', {'inputs': {'mode': 'release'}})
        self.assertEqual(release, Plan('full', publish=True, compose_tests=True, timer=True, retention=True))
        for event in ('pull_request', 'schedule', 'push', 'workflow_dispatch'):
            self.assertFalse(should_publish(release, event, 'refs/heads/feature', 'main'))
            self.assertEqual(should_publish(release, event, 'refs/heads/main', 'main'),
                             event in ('push', 'workflow_dispatch'))


class DeploymentTest(unittest.TestCase):
    def simulate(self, tier, fail='', trigger='timer'):
        # Stub node to check the shell's wait/exit behavior without running Docker.
        with tempfile.TemporaryDirectory() as directory:
            node = Path(directory) / 'node'
            node.write_text('#!/bin/sh\necho "$1" >> "$LOG"\ntest "$1" != "$FAIL"\n')
            node.chmod(0o755)
            log = Path(directory) / 'suites'
            result = subprocess.run(['.github/scripts/deployment-tests.sh', tier], capture_output=True,
                                    env={**os.environ, 'PATH': directory + os.pathsep + os.environ['PATH'],
                                         'GITHUB_STEP_SUMMARY': str(Path(directory) / 'summary'),
                                         'THINKFLOW_POSTGRES_IMAGE': 'test', 'LOG': str(log), 'E2E_BACKUP_TRIGGER': trigger,
                                         'FAIL': f'tests/e2e/{fail}.mjs'})
            self.assertEqual(result.returncode, int(bool(fail)), result.stderr)
            return [Path(path).stem for path in log.read_text().splitlines()]

    def test_deployment_tiers_and_parallel_failures(self):
        editor = ['nas-compose', 'restored-draft', 'restore-compose']
        full = editor + ['postgres-init', 'nas-permissions', 'backup-compose', 'backup-concurrency']
        self.assertEqual(self.simulate('ui'), ['nas-compose'])
        self.assertCountEqual(self.simulate('editor'), editor)
        for trigger in ('timer', 'cli'):
            self.assertCountEqual(self.simulate('full', trigger=trigger), full)
            for suite in full:
                with self.subTest(suite=suite, trigger=trigger):
                    self.simulate('full', suite, trigger)
