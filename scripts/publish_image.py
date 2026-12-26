#!/usr/bin/env python3
"""Publish the checked-out commit under the workflow's repository-wide release lock."""

import fcntl
import hashlib
import json
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from tempfile import TemporaryDirectory

from scripts import image_inputs, verified_oci


PREFIX = 'org.opencontainers.image.'
SHA = re.compile('[0-9a-f]{40}')
DIGEST = re.compile('sha256:[0-9a-f]{64}')
VERSION = re.compile(r'0\.00|0\.0\.[1-9][0-9]*')
# Companion image tags double as their OCI versions, independent of app numbering.
COMPANIONS = {'postgres-18.7': 'deploy/postgres', 'collaboration': 'collaboration'}
COMMIT_PREFIXES = ('sha-', *(name + '-sha-' for name in COMPANIONS))
PLATFORMS = {'amd64', 'arm64'}
TAGS = {'app': 'latest', 'postgres': 'postgres-18.7', 'collaboration': 'collaboration'}
SMOKE = {'app': 'new-level:smoke', 'postgres': 'new-level:postgres-smoke',
         'collaboration': 'new-level:collaboration-smoke'}
BUNDLE = 'io.thinkflow.release'
BASE = 'io.thinkflow.base'
HUB_IMAGE = re.compile(r'[a-z0-9]+(?:[-_]+[a-z0-9]+)*/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*')


def run(*args, missing_ok=False):
    result = subprocess.run(args, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode:
        # Authentication, rate limits and network errors cannot establish that a tag is free.
        if missing_ok and re.search(r'\b(MANIFEST_UNKNOWN|NAME_UNKNOWN)\b', result.stderr):
            return None
        raise RuntimeError(f'{args[0]} {args[1]} failed: {result.stderr.strip()}')
    return result.stdout.strip()


def next_version(versions):
    numbers = [0 if v == '0.00' else int(v.rsplit('.', 1)[1]) for v in versions]
    return f'0.0.{max(numbers) + 1}' if numbers else '0.00'


def git_versions():
    refs = {}
    for line in run('git', 'ls-remote', '--tags', 'origin').splitlines():
        sha, ref = line.split()
        tag = ref.removeprefix('refs/tags/v').removesuffix('^{}')
        if ref.startswith('refs/tags/v') and VERSION.fullmatch(tag):
            # Annotated tags have a second, peeled ref pointing to the commit.
            if ref.endswith('^{}') or tag not in refs:
                refs[tag] = sha
    return refs


@dataclass(frozen=True)
class Release:
    version: str
    sha: str
    digest: str
    bundle: str = ''
    base: str = ''


class Registry:
    def __init__(self, image):
        if not HUB_IMAGE.fullmatch(image) or len(image) > 255 or image.startswith('localhost/'):
            raise ValueError('DOCKERHUB_IMAGE must be a Docker Hub namespace/repository without a host or tag')
        self.image = image

    def tags(self):
        return set((run('crane', 'ls', self.image, missing_ok=True) or '').splitlines())

    def digest(self, tag):
        result = run('crane', 'digest', f'{self.image}:{tag}', missing_ok=True)
        if result is not None and not DIGEST.fullmatch(result):
            raise ValueError(f'Invalid digest returned for {tag}: {result}')
        return result

    @cache
    def manifest(self, digest):
        return json.loads(run('crane', 'manifest', f'{self.image}@{digest}'))

    def release(self, digest):
        manifest = self.manifest(digest)
        attrs = manifest.get('annotations', {})
        version = attrs.get(PREFIX + 'version', '')
        sha = attrs.get(PREFIX + 'revision', '')
        if not (VERSION.fullmatch(version) or version in COMPANIONS) or not SHA.fullmatch(sha) or not manifest.get('manifests'):
            raise ValueError(f'Missing release identity on image index {digest}')
        return Release(version, sha, digest, attrs.get(BUNDLE, ''), attrs.get(BASE, ''))

    def verify(self, release):
        found = set()
        for child in self.manifest(release.digest)['manifests']:
            platform = child['platform']
            arch = platform['architecture']
            if platform['os'] != 'linux' or arch not in PLATFORMS or arch in found:
                raise ValueError(f'Unexpected platform in {release.digest}: {platform}')
            config = json.loads(run('crane', 'config', f"{self.image}@{child['digest']}"))
            if config.get('architecture') != arch or config.get('os') != 'linux':
                raise ValueError(f'Platform mismatch in {arch} config')
            labels = config.get('config', {}).get('Labels') or {}
            if labels.get(PREFIX + 'revision') != release.sha or labels.get(PREFIX + 'version') != release.version:
                raise ValueError(f'Commit or version mismatch in {arch} config')
            found.add(arch)
        if found != PLATFORMS:
            raise ValueError(f'Missing release platforms: {PLATFORMS - found}')

    def upload(self, directory, tag):
        expected = 'sha256:' + hashlib.sha256((directory / 'index.json').read_bytes()).hexdigest()
        if self.digest(tag) is not None:
            raise ValueError(f'Fixed tag {tag} appeared during publication')
        subprocess.run(['crane', 'push', '--index', str(directory), f'{self.image}:{tag}'], check=True)
        if self.digest(tag) != expected:
            raise ValueError(f'Published index differs from tested manifests: {tag}')

    def assign(self, tag, digest, *, mutable=False):
        before = self.digest(tag)
        if before == digest:
            return
        if before and not mutable:
            raise ValueError(f'Fixed tag {tag} is already bound to {before}')
        subprocess.run(['crane', 'tag', f'{self.image}@{digest}', tag], check=True)
        if self.digest(tag) != digest:
            raise ValueError(f'Tag {tag} failed digest verification')


def fixed(service, sha):
    return ('' if service == 'app' else TAGS[service] + '-') + 'sha-' + sha


def read_image(registry, service, tag):
    digest = registry.digest(tag)
    if not digest:
        return None
    release = registry.release(digest)
    valid = VERSION.fullmatch(release.version) if service == 'app' else release.version == TAGS[service]
    if not valid or tag not in (TAGS[service], fixed(service, release.sha)):
        raise ValueError(f'Tag {tag} disagrees with index {digest}')
    return release


def bundle(plan):
    # Embed the release number and the three actual source revisions in every
    # changed index. The first successful push is enough to resume a release.
    sources = {name: item['sha'] for name, item in plan['images'].items()}
    return json.dumps({'version': plan['version'], 'sources': sources}, sort_keys=True, separators=(',', ':'))


class Inventory:
    """Reserve even interrupted releases and protect against late workflow reruns."""
    def __init__(self, registry, sha):
        if not SHA.fullmatch(sha) or run('git', 'rev-parse', 'HEAD') != sha:
            raise ValueError('GITHUB_SHA must match the checked-out commit')
        self.git = git_versions()
        self.by_version, self.by_sha = {}, {}
        self.sources = None
        self.ancestors = set(run('git', 'rev-list', sha).splitlines())
        for version, revision in self.git.items():
            self.record(version, revision)
        tags = registry.tags()
        # Only independent reads may overlap. Keep version assignment, orphan
        # detection, uploads and tag promotion in their original order.
        with ThreadPoolExecutor(max_workers=3) as pool:
            latest = {s: pool.submit(read_image, registry, s, tag) for s, tag in TAGS.items()}
            current = {s: pool.submit(read_image, registry, s, fixed(s, sha)) for s in TAGS}
            self.latest = {s: future.result() for s, future in latest.items()}
            self.current = {s: future.result() for s, future in current.items()}
        observed = [*self.latest.values(), *self.current.values()]
        # Older immutable tags with a Git tag are complete. Look for orphans
        # left by failed pushes, including those without a numeric alias yet.
        recorded = set(self.git.values())
        for tag in sorted(tags):
            if tag.startswith(COMMIT_PREFIXES):
                revision = tag.rsplit('-', 1)[1]
                if SHA.fullmatch(revision) and revision not in recorded and revision != sha:
                    service = next(s for s in TAGS if tag == fixed(s, revision))
                    observed.append(read_image(registry, service, tag))
        self.observed = set()
        for release in filter(None, observed):
            self.observed.add(release.sha)
            if release.bundle:
                info = json.loads(release.bundle)
                self.record(info['version'], release.sha)
                sources = info['sources']
                if (set(sources) != TAGS.keys() or not all(SHA.fullmatch(r) for r in sources.values())
                        or release.sha not in sources.values()):
                    raise ValueError('Invalid image sources in release index')
                if release.sha == sha:
                    if self.sources and self.sources != sources:
                        raise ValueError('Conflicting release sources')
                    self.sources = sources
            if VERSION.fullmatch(release.version):
                self.record(release.version, release.sha)
        for tag in tags:
            if VERSION.fullmatch(tag) and tag not in self.by_version:
                orphan = registry.release(registry.digest(tag))
                if orphan.version != tag:
                    raise ValueError(f'Unaccounted numeric tag {tag}')
                self.record(tag, orphan.sha)
        self.version = self.by_sha.get(sha) or next_version(self.by_version)
        self.promote = (self.observed | self.by_sha.keys()) <= self.ancestors

    def record(self, version, revision):
        if (not VERSION.fullmatch(version) or self.by_version.setdefault(version, revision) != revision
                or self.by_sha.setdefault(revision, version) != version):
            raise ValueError(f'Conflicting release assignments for {version}, {revision}')


def select(registry, sha, *, force=False, check_only=False):
    # Public read-only discovery. Never depend on the last push being a
    # successful release, and never substitute a new image on a historical retry.
    inv = Inventory(registry, sha)
    result = {'commit': sha, 'version': inv.version, 'images': {}}
    for service, tag in TAGS.items():
        old = inv.latest[service]
        current = inv.current[service]
        prior = None
        if force and check_only:
            pass
        elif inv.sources:
            source = inv.sources[service]
            prior = read_image(registry, service, fixed(service, source))
            if prior is None and (source != sha or inv.version in inv.git):
                raise ValueError(f'Missing original image for {service} at {source}')
        elif current:
            prior = current
        elif inv.version in inv.git:
            raise ValueError(f'Git records v{inv.version} but its original image index is missing')
        elif not force and old and old.sha in inv.ancestors and not image_inputs.changed(service, old.sha):
            if registry.digest(fixed(service, old.sha)) == old.digest:
                base_ok = (old.base == image_inputs.base_fingerprint(service) if old.base else
                           image_inputs.compatible_legacy_base(service, registry.manifest(old.digest), registry.image))
                if base_ok:
                    prior = old
        if prior:
            result['images'][service] = dict(sha=prior.sha, version=prior.version, digest=prior.digest, base=prior.base)
        else:
            result['images'][service] = dict(sha=sha, version=inv.version if service == 'app' else tag,
                                             digest='', base=image_inputs.base_fingerprint(service))
    return result


def pull_pinned(image, digest, root, arch, *, background=False):
    if arch not in PLATFORMS or not DIGEST.fullmatch(digest):
        raise ValueError('Invalid pinned image or architecture')
    reference = f'{image}@{digest}'
    # Job-local locks live outside the uploaded architecture directories.
    # Only a successful pull can satisfy a concurrent prepare for this ref.
    with (root / f'.pull-{arch}-{digest}').open('a+') as marker:
        fcntl.flock(marker, fcntl.LOCK_EX)
        marker.seek(0)
        if marker.read() == reference:
            print(f'{arch} using prefetched {reference}')
        else:
            print(f'{arch} pulling {reference}')
            subprocess.run(['docker', 'pull', '--platform', f'linux/{arch}', reference],
                           check=True, timeout=60 if background else None)
            marker.truncate(0)
            marker.write(reference)
    return reference


def prefetch(plan, image, root, arch):
    """Warm pinned dependencies while the verification job sets up Node and downloads artifacts."""
    root.mkdir(exist_ok=True, parents=True)

    def warm(service):
        digest = plan['images'][service]['digest']
        if digest:
            pull_pinned(image, digest, root, arch, background=True)

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(warm, ('postgres', 'collaboration')))


def prepare(plan, image, root, arch):
    """Load each candidate once, before any of the three-service tests run."""
    if arch not in PLATFORMS:
        raise ValueError('Unknown architecture')
    path = root / arch
    path.mkdir(exist_ok=True, parents=True)

    def load_service(service):
        tag = SMOKE[service]
        item = plan['images'][service]
        digest = item['digest']
        if digest:
            reference = pull_pinned(image, digest, root, arch)
            subprocess.run(['docker', 'tag', reference, tag], check=True)
            info = json.loads(run('docker', 'image', 'inspect', tag))[0]
            labels = info['Config']['Labels']
            if (info['Os'] != 'linux' or info['Architecture'] != arch or
                    labels.get(PREFIX + 'revision') != item['sha'] or labels.get(PREFIX + 'version') != item['version']):
                raise ValueError(f'Published {service} identity mismatch')
        else:
            digest = verified_oci.load(path / (service + '.tar'), tag, arch, item['sha'], item['version'])
        print(f'{arch} {service}: tested input {digest}')
        return service, digest

    # Each task owns a distinct tag. Finish all three checks before issuing
    # any receipt, including on partial retries with a failed pull or load.
    with ThreadPoolExecutor(max_workers=len(SMOKE)) as pool:
        tested = dict(pool.map(load_service, SMOKE))
    (path / 'tested.json').write_text(json.dumps({'arch': arch, 'plan': plan, 'digests': tested}))


def tested_digests(root, plan):
    # Independent jobs upload only after their checks pass. Partial reruns
    # must not combine receipts from different builds of the same commit.
    def receipt_at(name):
        return json.loads((root / name / 'tested.json').read_text())

    amd64 = receipt_at('receipt-core')
    for group in ('features', 'deployment'):
        if receipt_at('receipt-' + group) != amd64:
            raise ValueError(f'AMD64 {group} tested different images')
    digests = {s: {} for s in TAGS}
    for arch, receipt in [('amd64', amd64), ('arm64', receipt_at('arm64'))]:
        if receipt['arch'] != arch or receipt['plan'] != plan:
            raise ValueError(f'{arch} artifacts are not from this release plan')
        for service, item in plan['images'].items():
            digest = receipt['digests'][service]
            if not DIGEST.fullmatch(digest) or (item['digest'] and item['digest'] != digest):
                raise ValueError(f'Mismatched tested digest for {service}/{arch}')
            digests[service][arch] = digest
    return digests


def publish(registry, plan, root):
    """Promote only the tested manifests. No Docker daemon runs in this job."""
    sha, version = plan['commit'], plan['version']
    inv = Inventory(registry, sha)
    if inv.version != version:
        raise ValueError('Release numbering changed since the test run, retry the whole workflow')
    if set(plan['images']) != TAGS.keys():
        raise ValueError('Expected exactly three services')
    digests = tested_digests(root, plan)
    releases = {}
    expected = {}
    for service, item in plan['images'].items():
        source = item['sha']
        tag = fixed(service, source)
        if not SHA.fullmatch(source) or source not in inv.ancestors:
            raise ValueError(f'Invalid source for {service}')
        if inv.sources and inv.sources[service] != source:
            raise ValueError(f'Inconsistent retry for {service}')
        if item['digest']:
            image = read_image(registry, service, tag)
            if not image or image.digest != item['digest']:
                raise ValueError(f'Tested {tag} is missing or changed')
        else:
            if source != sha or item['version'] != (version if service == 'app' else TAGS[service]):
                raise ValueError(f'Bad release identity for {service}')
            image = inv.current[service]
            if not image:
                if version in inv.git:
                    raise ValueError('Git records a release but its original image index is missing')
                attrs = {PREFIX + 'revision': sha, PREFIX + 'version': item['version'], BUNDLE: bundle(plan)}
                if item['base']:
                    attrs[BASE] = item['base']
                with TemporaryDirectory() as directory:
                    layout = Path(directory) / service
                    verified_oci.assemble(root, service, source, item['version'], digests[service], layout, attrs)
                    registry.upload(layout, tag)
                image = read_image(registry, service, tag)
            if not image or image.bundle != bundle(plan):
                raise ValueError(f'Release record mismatch for {tag}')
            remote = {child['platform']['architecture']: child['digest']
                      for child in registry.manifest(image.digest)['manifests']}
            if remote != digests[service]:
                raise ValueError(f'Published platforms differ from tested images for {service}')
        if image.version != item['version']:
            raise ValueError(f'Version mismatch for {tag}')
        registry.verify(image)
        expected[tag] = image.digest
        releases[service] = image

    app = releases['app']
    if sha not in inv.by_sha and all(item['digest'] for item in plan['images'].values()):
        print('No changed images. Verified the existing set without creating release tags.')
        return app
    registry.assign(version, app.digest)
    expected[version] = app.digest
    if inv.promote:
        # Finish the two dependencies before making a new app visible.
        for service in ('postgres', 'collaboration', 'app'):
            tag = TAGS[service]
            prior = inv.latest[service]
            if registry.digest(tag) != (prior.digest if prior else None):
                raise ValueError(f'{tag} changed during publication')
            target = releases[service].digest
            if not prior or prior.digest != target:
                registry.assign(tag, target, mutable=True)
            expected[tag] = target

    if version not in inv.git:
        subprocess.run(['git', 'push', 'origin', f'{sha}:refs/tags/v{version}'], check=True)
    if git_versions().get(version) != sha:
        raise ValueError(f'Git tag v{version} failed verification')
    with ThreadPoolExecutor(max_workers=3) as pool:
        for tag, actual in zip(expected, pool.map(registry.digest, expected)):
            if actual != expected[tag]:
                raise ValueError(f'Digest mismatch after publication: {tag}')
    print(f'v{version} {sha} stable tags: {"verified" if inv.promote else "preserved newer release"}')
    for service, image in releases.items():
        print(f'{service}: {fixed(service, image.sha)}@{image.digest} linux/amd64 linux/arm64')
    return app


def pin_compose(registry, plan, destination):
    template = Path('compose.yaml').read_text()
    pins = {}
    for service, tag in TAGS.items():
        item = plan['images'][service]
        source = fixed(service, item['sha'])
        digest = registry.digest(source)
        if not digest or (item['digest'] and item['digest'] != digest):
            raise ValueError(f'Invalid pinned digest for {service}')
        pins[service] = f'{registry.image}:{source}@{digest}'
        template = template.replace('tiger2896/new_level:' + tag, pins[service])
    destination.write_text(template)
    result = json.loads(run('docker', 'compose', '-p', 'thinkflow', '--env-file', '/dev/null',
                            '-f', str(destination), 'config', '--format', 'json'))['services']
    if {s: cfg['image'] for s, cfg in result.items()} != pins:
        raise ValueError('Unexpected Compose image references')
    for service, keys in {'app': ['DB_PASSWORD', 'COLLAB_SECRET'], 'postgres': ['DB_PASSWORD', 'POSTGRES_PASSWORD'],
                          'collaboration': ['COLLAB_SECRET']}.items():
        if any(result[service]['environment'][k] != '' for k in keys):
            raise ValueError('Compose credentials must be blank')


def main():
    command = sys.argv[1]
    sha = os.environ['GITHUB_SHA']
    root = Path(os.environ['RUNNER_TEMP']) / 'tested'
    registry = Registry(os.environ['DOCKERHUB_IMAGE'])
    if command == 'plan':
        plan = select(registry, sha, force=os.getenv('REBUILD_ALL') == 'true',
                      check_only=os.getenv('PUBLISH') != 'true')
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            print('plan=' + json.dumps(plan, separators=(',', ':')), file=output)
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as summary:
            for service, item in plan['images'].items():
                line = f"{service} {'reuse' if item['digest'] else 'build'} {item['sha']} {item['digest']}"
                print(line)
                print('- ' + line, file=summary)
        return
    plan = json.loads(os.environ['IMAGE_PLAN'])
    if plan['commit'] != sha:
        raise ValueError('Unexpected plan commit')
    if command == 'prefetch':
        prefetch(plan, registry.image, root, os.environ['ARCH'])
    elif command == 'prepare':
        prepare(plan, registry.image, root, os.environ['ARCH'])
    elif command == 'publish':
        publish(registry, plan, root)
        pin_compose(registry, plan, root.parent / 'docker-compose.yml')
    else:
        raise ValueError('Unknown command')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, RuntimeError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        sys.exit(str(error))
