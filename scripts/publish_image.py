#!/usr/bin/env python3
"""Publish the checked-out commit under the workflow's repository-wide release lock."""

import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from functools import cache


PREFIX = 'org.opencontainers.image.'
SHA = re.compile('[0-9a-f]{40}')
DIGEST = re.compile('sha256:[0-9a-f]{64}')
VERSION = re.compile(r'0\.00|0\.0\.[1-9][0-9]*')
POSTGRES = 'postgres-17.6'
POSTGRES_SHA = POSTGRES + '-sha-'
PLATFORMS = {'amd64', 'arm64'}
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
        if not (VERSION.fullmatch(version) or version == POSTGRES) or not SHA.fullmatch(sha) or not manifest.get('manifests'):
            raise ValueError(f'Missing release identity on image index {digest}')
        return Release(version, sha, digest)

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

    def build(self, version, sha):
        # The database has its own OCI version and never consumes an app version.
        context, prefix = ('deploy/postgres', POSTGRES_SHA) if version == POSTGRES else ('.', 'sha-')
        labels = [PREFIX + 'revision=' + sha, PREFIX + 'version=' + version]
        args = ['docker', 'buildx', 'build', '--platform', 'linux/amd64,linux/arm64',
                '--provenance=false', '--sbom=false', '--output', 'type=image,push=true,oci-mediatypes=true',
                '--tag', self.image + ':' + prefix + sha]
        for label in labels:
            args.extend(['--label', label, '--annotation', 'index:' + label])
        subprocess.run([*args, context], check=True)

    def assign(self, tag, digest, *, mutable=False):
        before = self.digest(tag)
        if before == digest:
            return
        if before and not mutable:
            raise ValueError(f'Fixed tag {tag} is already bound to {before}')
        subprocess.run(['crane', 'tag', f'{self.image}@{digest}', tag], check=True)
        if self.digest(tag) != digest:
            raise ValueError(f'Tag {tag} failed digest verification')


def publish(registry, sha):
    if not SHA.fullmatch(sha) or run('git', 'rev-parse', 'HEAD') != sha:
        raise ValueError('GITHUB_SHA must match the checked-out commit')
    git_tags = git_versions()
    by_version, by_sha = {}, {}
    images, databases = {}, {}

    def record(version, revision):
        if by_version.setdefault(version, revision) != revision or by_sha.setdefault(revision, version) != version:
            raise ValueError(f'Conflicting release assignments for {version}, {revision}')

    def observe(tag, *, required=True):
        digest = registry.digest(tag)
        if digest is None:
            if required:
                raise ValueError(f'Listed tag {tag} disappeared')
            return None
        release = registry.release(digest)
        if release.version == POSTGRES:
            allowed = (POSTGRES, POSTGRES_SHA + release.sha)
            index = databases
        else:
            allowed = (release.version, 'sha-' + release.sha, 'latest')
            index = images
            record(release.version, release.sha)
        if tag not in allowed:
            raise ValueError(f'Tag {tag} disagrees with index {digest}')
        if index.setdefault(release.sha, release) != release:
            raise ValueError(f'Multiple digests for {release.sha}')
        return release

    def ensure(index, version, tag):
        release = index.get(sha)
        if release is None:
            if version in git_tags:
                raise ValueError(f'Git records v{version} but its original image index is missing')
            registry.build(version, sha)
            release = observe(tag)
        if (release.version, release.sha) != (version, sha):
            raise ValueError('Build returned an unexpected release identity')
        registry.verify(release)
        registry.assign(tag, release.digest)
        return release

    for version, revision in git_tags.items():
        record(version, revision)
    tags = registry.tags()
    # Completed releases are recorded in Git. Inspect orphaned SHA and version
    # tags as well: a previous job may have stopped after any registry write.
    recorded_commits = set(by_sha)
    for tag in sorted(tags):
        if VERSION.fullmatch(tag) and tag not in git_tags:
            observe(tag)
        elif tag.startswith(('sha-', POSTGRES_SHA)):
            revision = tag.rsplit('-', 1)[1]
            if SHA.fullmatch(revision) and revision not in recorded_commits:
                observe(tag)
    latest = observe('latest', required=False)
    postgres_latest = observe(POSTGRES, required=False)
    sha_tag = 'sha-' + sha
    postgres_tag = POSTGRES_SHA + sha
    observe(sha_tag, required=False)
    observe(postgres_tag, required=False)
    version = by_sha.get(sha) or next_version(by_version)
    observe(version, required=False)
    record(version, sha)
    release = ensure(images, version, sha_tag)
    postgres = ensure(databases, POSTGRES, postgres_tag)
    registry.assign(version, release.digest)

    # Use commit ancestry, not completion time or tag number. A delayed
    # ancestor can still receive its fixed tags without replacing latest.
    ancestors = set(run('git', 'rev-list', sha).splitlines())
    can_promote = (by_sha.keys() | databases.keys()) <= ancestors
    expected = {version: release.digest, sha_tag: release.digest, postgres_tag: postgres.digest}
    if can_promote:
        # Prepare the companion before exposing the new application via latest.
        for tag, prior, target in [(POSTGRES, postgres_latest, postgres), ('latest', latest, release)]:
            if registry.digest(tag) != (prior.digest if prior else None):
                raise ValueError(f'{tag} changed during publication')
            registry.assign(tag, target.digest, mutable=True)
            expected[tag] = target.digest

    if version not in git_tags:
        subprocess.run(['git', 'push', 'origin', f'{sha}:refs/tags/v{version}'], check=True)
    if git_versions().get(version) != sha:
        raise ValueError(f'Git tag v{version} failed verification')
    for tag, digest in expected.items():
        if registry.digest(tag) != digest:
            raise ValueError(f'Digest mismatch after publication: {tag}')
    print(f'{registry.image}:{version} {sha_tag} {release.digest} linux/amd64 linux/arm64 '
          f'latest={"published" if can_promote else "skipped (newer or divergent release)"}')
    print(f'{registry.image}:{postgres_tag} {postgres.digest} linux/amd64 linux/arm64 '
          f'{POSTGRES}={"published" if can_promote else "skipped"}')
    return release


if __name__ == '__main__':
    try:
        publish(Registry(os.environ['DOCKERHUB_IMAGE']), os.environ['GITHUB_SHA'])
    except (ValueError, KeyError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
