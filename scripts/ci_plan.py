"""Choose the heaviest required GitHub Actions checks for the whole change."""
from dataclasses import dataclass
from fnmatch import fnmatchcase
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from scripts.check_compose import SOURCE, render


TIERS = ('docs', 'compose', 'unit', 'browser', 'ui', 'editor', 'full')
# Expensive checks are the safe default for unknown files. Automatic releases
# are opt-in by path and are gated again by the event and branch in the job.
RELEASE_FILES = {
    'Dockerfile', '.dockerignore', 'index.html', 'go.mod', 'go.sum', SOURCE,
    'scripts/ci_plan.py', 'scripts/publish_image.py', '.github/workflows/dockerhub.yml',
    'scripts/image_inputs.py', 'scripts/verified_oci.py', '.github/scripts/install-crane.sh',
    '.github/scripts/smoke.sh', '.github/scripts/deployment-tests.sh',
}
EDITOR = {
    'Editor.tsx', 'Workspace.tsx', 'App.tsx', 'data.ts', 'live.tsx', 'OfflineLibrary.tsx',
    'VersionHistory.tsx', 'VersionPreview.tsx', 'HistoryExtract.tsx', 'SharedPage.tsx',
    'markdown.ts', 'portable.ts', 'Exchange.tsx',
}
BACKUP = {'Backups.tsx', 'BackupNotice.tsx', 'backups.css', 'backup-notice.css'}
COMPOSE_CHECKS = {'scripts/check_compose.py', 'tests/test_compose.py', '.github/workflows/compose.yml'}
TIMER = {
    '.github/scripts/deployment-tests.sh', '.github/workflows/dockerhub.yml',
    'main.go', 'server/app.go', 'server/command.go', 'server/retention.go',
    'tests/e2e/backup-compose.mjs', 'tests/e2e/compose-helper.mjs', 'Dockerfile', SOURCE,
}


def release_input(path):
    return (path in RELEASE_FILES or
            path.startswith(('web/', 'public/', 'collaboration/', 'server/', 'migrations/', 'deploy/')) or
            ('/' not in path and any(fnmatchcase(path, pattern) for pattern in
                                     ('package*.json', 'tsconfig*.json', 'vite.config.*', '*.go'))))


@dataclass(frozen=True)
class Plan:
    tier: str
    publish: bool = False
    compose_tests: bool = False
    timer: bool = False
    retention: bool = False


def comments_only(old, new):
    # Compare the source as well as the rendered model. An expression replaced
    # by today's default must still trigger the deployment tests. Conversely a
    # '#' inside a quoted value or YAML block scalar may be real data.
    def code(text):
        return [line for raw in text.splitlines()
                if (line := re.sub(r'(^|\s+)#.*$', '', raw).rstrip())]

    if code(old) != code(new):
        return False
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / SOURCE).write_text(old)
        before = render(root)
        (root / SOURCE).write_text(new)
        return before == render(root)


def classify(paths, *, comments=False):
    tiers = {'docs'}
    publish = compose_tests = timer = retention = False
    for path in paths:
        name = Path(path).name
        if path in COMPOSE_CHECKS or ('compose' in name and name.endswith(('.yaml', '.yml'))):
            compose_tests = True
            tiers.add('compose')
            if path != SOURCE or comments:
                continue
        elif path.startswith('docs/') or path.endswith('.md'):
            continue
        if path.endswith(('_test.go', '.test.mjs')) or path.startswith('tests/test_'):
            tiers.add('unit')
            continue
        publish |= release_input(path)
        if path.startswith('web/') and name not in BACKUP:
            tiers.add('editor' if name in EDITOR or path.startswith('web/editor/') else 'ui')
        elif path in ('index.html', 'public/sw.js'):
            tiers.add('editor')
        elif path in ('tests/e2e/backup-ui.mjs', 'tests/e2e/editor-input.mjs', 'tests/e2e/writing-tools.mjs'):
            tiers.add('browser')
        else:
            # Includes backend, collaboration, build inputs, CI itself, E2E
            # helpers and unknown paths. Never downgrade a mixed change.
            tiers.add('full')
            timer |= path in TIMER or path.startswith(('server/backup', 'deploy/', 'migrations/'))
            retention |= path == 'server/retention.go'
    return Plan(max(tiers, key=TIERS.index), publish, compose_tests, timer, retention)


def changes(base):
    # The PR checkout is GitHub's merge commit. Compare it with the base we
    # actually tested. A push may contain multiple commits or a force-push.
    if not base or not re.fullmatch('[0-9a-f]{40}', base) or base == '0' * 40:
        raise ValueError('Missing comparison commit')
    diff = subprocess.check_output(['git', 'diff', '--name-only', '--no-renames', '-z', base, 'HEAD', '--'])
    paths = set(os.fsdecode(diff).split('\0')) - {''}
    comments = False
    if SOURCE in paths:
        old = subprocess.check_output(['git', 'show', f'{base}:{SOURCE}'], text=True)
        comments = comments_only(old, Path(SOURCE).read_text())
    return classify(paths, comments=comments)


def pending_checks(base, current):
    # Only an actual release should inherit checks for earlier failed pushes.
    # Pick the latest release on the base's first-parent chain, not the
    # largest version (a late rerun may have assigned it to an older commit).
    try:
        tag = subprocess.check_output(['git', 'describe', '--first-parent', '--tags', '--abbrev=0',
                                       '--match', 'v0.00', '--match', 'v0.0.[0-9]*', base],
                                      stderr=subprocess.PIPE, text=True).strip()
        if not re.fullmatch(r'v0\.00|v0\.0\.[1-9][0-9]*', tag):
            raise ValueError('Unexpected release tag')
        previous = subprocess.check_output(['git', 'rev-parse', f'refs/tags/{tag}^{{commit}}'], text=True).strip()
        if previous == base:
            return current
        pending = changes(previous)
    except (ValueError, OSError, subprocess.CalledProcessError):
        # A fresh repository has no release tag yet.
        return Plan('full', publish=True, compose_tests=True, timer=True, retention=True)
    return Plan(max(current.tier, pending.tier, key=TIERS.index), True,
                current.compose_tests or pending.compose_tests, current.timer or pending.timer,
                current.retention or pending.retention)


def plan(event, payload):
    if event == 'schedule':
        return Plan('full', compose_tests=True, timer=True, retention=True)
    if event == 'workflow_dispatch':
        mode = payload.get('inputs', {}).get('mode')
        if mode in ('ui', 'editor'):
            return Plan(mode)
        return Plan('full', publish=mode == 'release', compose_tests=True, timer=True, retention=True)
    if event not in ('pull_request', 'push'):
        raise ValueError('Unsupported event')
    base = payload.get('before') if event == 'push' else payload['pull_request']['base']['sha']
    try:
        current = changes(base)
        if event == 'push' and current.publish:
            return pending_checks(base, current)
        return current
    except (ValueError, OSError, subprocess.CalledProcessError):
        print('::warning::Cannot establish the diff. Running all checks without publishing.')
        return Plan('full', compose_tests=True, timer=True, retention=True)


def should_publish(selection, event, ref, default_branch):
    return (selection.publish and event in ('push', 'workflow_dispatch')
            and ref == 'refs/heads/' + default_branch)


if __name__ == '__main__':
    event = os.environ['GITHUB_EVENT_NAME']
    payload = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_text())
    selection = plan(event, payload)
    release = should_publish(selection, event, os.environ['GITHUB_REF'], payload['repository']['default_branch'])
    outputs = {
        'tier': selection.tier, 'publish': release, 'compose_tests': selection.compose_tests,
        'backup': 'timer' if selection.timer else 'cli', 'retention': int(selection.retention),
    }
    with open(os.environ['GITHUB_OUTPUT'], 'a') as out, open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as summary:
        for key, value in outputs.items():
            line = f'{key}={str(value).lower()}'
            print(line)
            print(line, file=out)
            print('- ' + line, file=summary)
