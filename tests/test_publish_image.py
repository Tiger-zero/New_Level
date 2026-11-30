"""Run with python3 -m unittest discover -s tests -p test_publish_image.py."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import publish_image as pub


OLD = '1' * 40
NEW = '2' * 40


class Registry:
    image = 'example/app'

    def __init__(self):
        self.refs = {}
        self.releases = {}
        self.builds = 0
        self.fail = None

    def tags(self):
        return set(self.refs)

    def digest(self, tag):
        return self.refs.get(tag)

    def release(self, digest):
        return self.releases[digest]

    def verify(self, release):
        assert self.releases[release.digest] == release

    def build(self, version, sha):
        self.builds += 1
        digest = 'sha256:' + str(self.builds).zfill(64)
        self.releases[digest] = pub.Release(version, sha, digest)
        self.refs['sha-' + sha] = digest

    def assign(self, tag, digest, *, mutable=False):
        if self.fail == tag:
            self.fail = None
            raise RuntimeError('injected tag failure')
        if not mutable and tag in self.refs and self.refs[tag] != digest:
            raise ValueError('fixed tag collision')
        self.refs[tag] = digest


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        self.registry = Registry()
        self.git = {}
        self.head = OLD
        self.fail_git = False
        self.enterContext(patch.object(pub, 'git_versions', lambda: self.git.copy()))
        self.enterContext(patch.object(pub, 'run', self.read_git))
        self.enterContext(patch.object(pub.subprocess, 'run', self.push_git))

    def read_git(self, *args):
        if args == ('git', 'rev-parse', 'HEAD'):
            return self.head
        if args == ('git', 'rev-list', self.head):
            return '\n'.join([NEW, OLD]) if self.head == NEW else OLD
        self.fail(args)

    def push_git(self, args, check):
        self.assertEqual(args[:3], ['git', 'push', 'origin'])
        if self.fail_git:
            self.fail_git = False
            raise RuntimeError('injected Git failure')
        sha, version = args[3].split(':refs/tags/v')
        self.assertEqual(self.git.setdefault(version, sha), sha)

    def publish(self):
        return pub.publish(self.registry, self.head)

    def test_docker_hub_name(self):
        self.assertEqual(pub.Registry('tiger-zero/new_level').image, 'tiger-zero/new_level')
        for value in ('host:5000/name', 'registry.example/name', 'org/repo:tag', 'org/image@sha256:01',
                      'a/b/c', 'repo', 'localhost/repo', 'Capital/letters', 'org/../repo', '-org/repo'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                pub.Registry(value)

    def test_missing_published_image(self):
        previous = self.publish()
        self.registry.refs.clear()
        with self.assertRaisesRegex(ValueError, 'original image index is missing'):
            self.publish()
        self.assertEqual(self.registry.builds, 1)
        self.assertEqual(self.git[previous.version], OLD)

    def test_numbering(self):
        self.assertEqual(pub.next_version([]), '0.00')
        self.assertEqual(pub.next_version(['0.00']), '0.0.1')
        self.assertEqual(pub.next_version(['0.0.9', '0.0.2', '0.00']), '0.0.10')
        self.assertEqual(pub.next_version(['0.0.99', '0.0.100']), '0.0.101')

    def test_repeat_same_commit(self):
        first = self.publish()
        self.assertEqual(self.publish(), first)
        self.assertEqual(self.registry.builds, 1)
        self.assertEqual(set(self.registry.refs.values()), {first.digest})
        self.assertEqual(self.git, {'0.00': OLD})

    def test_resume_after_tag_failures(self):
        for failure in ('0.00', 'latest', 'git'):
            with self.subTest(failure=failure):
                self.registry = Registry()
                self.git.clear()
                self.registry.fail = failure
                self.fail_git = failure == 'git'
                with self.assertRaises(RuntimeError):
                    self.publish()
                resumed = self.publish()
                self.assertEqual(self.registry.builds, 1)
                self.assertEqual(resumed.version, '0.00')
                self.assertEqual(self.registry.refs, dict.fromkeys(['latest', '0.00', 'sha-' + OLD], resumed.digest))
                self.assertEqual(self.git, {'0.00': OLD})

    def test_orphan_reserves_version(self):
        self.registry.fail = '0.00'
        with self.assertRaises(RuntimeError):
            self.publish()
        self.head = NEW
        newer = self.publish()
        self.assertEqual(newer.version, '0.0.1')
        self.head = OLD
        older = self.publish()
        self.assertEqual(older.version, '0.00')
        self.assertEqual(self.registry.refs['latest'], newer.digest)

    def test_late_first_attempt(self):
        self.head = NEW
        newer = self.publish()
        self.head = OLD
        older = self.publish()
        self.assertEqual(older.version, '0.0.1')
        self.assertEqual(self.registry.refs['latest'], newer.digest)
        self.assertEqual(self.registry.refs[older.version], older.digest)

    def test_fixed_tag_collision_fails_before_build(self):
        self.head = NEW
        first = self.publish()
        self.git[first.version] = OLD
        self.head = OLD
        with self.assertRaisesRegex(ValueError, 'Conflicting release'):
            self.publish()
        self.assertEqual(self.registry.builds, 1)
        self.assertEqual(self.registry.digest(first.version), first.digest)


if __name__ == '__main__':
    unittest.main()
