"""Decide whether a released image still matches the current build inputs."""
from concurrent.futures import ThreadPoolExecutor
from functools import cache
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess


CONTEXTS = {'app': '.', 'postgres': 'deploy/postgres', 'collaboration': 'collaboration'}
DIGEST = re.compile(r'sha256:[0-9a-f]{64}')


def _input(service, path):
    if path.endswith(('.md', '_test.go', '.test.mjs')) or path.startswith(('tests/', 'docs/')):
        return False
    if service != 'app':
        return path.startswith(CONTEXTS[service] + '/')
    # The release tooling also determines the app's OCI metadata and packaging.
    return (path.startswith(('web/', 'public/', 'server/', 'migrations/', '.github/scripts/'))
            or (path.startswith('scripts/') and path not in (
                'scripts/check_compose.py', 'scripts/ci_summary.py', 'scripts/build_summary.py'))
            or path in ('.github/workflows/dockerhub.yml', 'Dockerfile', '.dockerignore',
                        'index.html', 'go.mod', 'go.sum')
            or ('/' not in path and (path.endswith('.go') or
                                     path.startswith(('package', 'tsconfig', 'vite.config.')))))


def changed(service: str, sha: str) -> bool:
    # Compare against this image's actual source, not the last *push*. A failed
    # release or a rename across build contexts must not mask pending changes.
    if not re.fullmatch('[0-9a-f]{40}', sha):
        return True
    diff = subprocess.run(['git', 'diff', '--name-only', '--no-renames', '-z', sha, 'HEAD', '--'],
                          capture_output=True)
    return bool(diff.returncode) or any(_input(service, p) for p in os.fsdecode(diff.stdout).split('\0') if p)


def _floating(service):
    """Resolve literal FROM references used by the three production Dockerfiles."""
    images = set()
    stages = {'scratch'}
    for line in (Path(CONTEXTS[service]) / 'Dockerfile').read_text().splitlines():
        fields = line.split()
        if not fields or fields[0].lower() != 'from':
            continue
        image = fields[2] if fields[1].startswith('--platform=') else fields[1]
        if image not in stages and '@sha256:' not in image:
            if '$' in image or image.startswith('-') or '\\' in image:
                raise ValueError(f'Expected a literal base image in {service}')
            images.add(image)
        if fields[-2].lower() == 'as':
            stages.add(fields[-1])
    return sorted(images)


@cache
def _digest(image):
    value = subprocess.check_output(['crane', 'digest', image], text=True).strip()
    if not DIGEST.fullmatch(value):
        raise ValueError(f'Invalid base digest for {image}')
    return value


def base_fingerprint(service: str) -> str:
    # Digest-pinned FROM changes are already covered by the source comparison.
    names = _floating(service)
    if not names:
        return ''
    with ThreadPoolExecutor(max_workers=3) as pool:
        bases = dict(zip(names, pool.map(_digest, names)))
    return 'sha256:' + hashlib.sha256(json.dumps(bases, sort_keys=True).encode()).hexdigest()


def _layers(reference, arch):
    manifest = subprocess.check_output(['crane', 'manifest', '--platform', f'linux/{arch}', reference])
    return [layer['digest'] for layer in json.loads(manifest)['layers']]


def compatible_legacy_base(service: str, manifest: dict, image: str) -> bool:
    """Older indexes lack a base fingerprint. The final app cannot prove its build stages."""
    bases = _floating(service)
    if not bases:
        return True
    if service == 'app':
        return False
    if service != 'collaboration' or len(bases) != 1:
        return False
    base = bases[0] + '@' + _digest(bases[0])
    expected = {'amd64', 'arm64'}
    for child in manifest['manifests']:
        arch = child['platform']['architecture']
        if child['platform']['os'] != 'linux' or arch not in expected:
            return False
        expected.remove(arch)
        layers = _layers(base, arch)
        if not layers or _layers(image + '@' + child['digest'], arch)[:len(layers)] != layers:
            return False
    return not expected
