"""Run with python3 -m unittest discover -s tests -p test_publish_image.py."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import publish_image as pub


OLD = '1' * 40
NEW = '2' * 40
DB = 'postgres-18.7'
DB_SHA = DB + '-sha-'
COLLAB = 'collaboration'
COLLAB_SHA = COLLAB + '-sha-'


class Registry:
    image = 'example/app'

    def __init__(self):
        self.refs = {}
        self.releases = {}
        self.builds = []
        self.verified = []
        self.fail = None

    def tags(self):
        return set(self.refs)

    def digest(self, tag):
        return self.refs.get(tag)

    def release(self, digest):
        return self.releases[digest]

    def verify(self, release):
        assert self.releases[release.digest] == release
        self.verified.append(release.digest)

    def build(self, version, sha):
        self.builds.append((version, sha))
        digest = 'sha256:' + str(len(self.builds)).zfill(64)
        self.releases[digest] = pub.Release(version, sha, digest)
        tag = {DB: DB_SHA, COLLAB: COLLAB_SHA}.get(version, 'sha-') + sha
        self.refs[tag] = digest
        if self.fail == tag:
            self.fail = None
            raise RuntimeError('injected failure after index push')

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
        self.assertEqual(len(self.registry.builds), 3)
        self.assertEqual(self.git[previous.version], OLD)

    def test_numbering(self):
        self.assertEqual(pub.next_version([]), '0.00')
        self.assertEqual(pub.next_version(['0.00']), '0.0.1')
        self.assertEqual(pub.next_version(['0.0.9', '0.0.2', '0.00']), '0.0.10')
        self.assertEqual(pub.next_version(['0.0.99', '0.0.100']), '0.0.101')

    def test_repeat_same_commit(self):
        first = self.publish()
        self.assertEqual(self.publish(), first)
        self.assertEqual(self.registry.builds, [('0.00', OLD), (DB, OLD), (COLLAB, OLD)])
        db = self.registry.refs[DB]
        collab = self.registry.refs[COLLAB]
        self.assertEqual(len({first.digest, db, collab}), 3)
        self.assertEqual(self.registry.verified, [first.digest, db, collab] * 2)
        self.assertEqual(self.registry.refs, {'latest': first.digest, '0.00': first.digest,
                                             'sha-' + OLD: first.digest, DB: db, DB_SHA + OLD: db,
                                             COLLAB: collab, COLLAB_SHA + OLD: collab})
        self.assertEqual(self.git, {'0.00': OLD})

    def test_resume_after_tag_failures(self):
        for failure in ('sha-' + OLD, DB_SHA + OLD, COLLAB_SHA + OLD, '0.00', DB, COLLAB, 'latest', 'git'):
            with self.subTest(failure=failure):
                self.registry = Registry()
                self.git.clear()
                self.registry.fail = failure
                self.fail_git = failure == 'git'
                with self.assertRaises(RuntimeError):
                    self.publish()
                resumed = self.publish()
                self.assertEqual(self.registry.builds, [('0.00', OLD), (DB, OLD), (COLLAB, OLD)])
                self.assertEqual(resumed.version, '0.00')
                db = self.registry.refs[DB_SHA + OLD]
                collab = self.registry.refs[COLLAB_SHA + OLD]
                self.assertEqual(self.registry.refs, {'latest': resumed.digest, '0.00': resumed.digest,
                                                      'sha-' + OLD: resumed.digest, DB: db, DB_SHA + OLD: db,
                                                      COLLAB: collab, COLLAB_SHA + OLD: collab})
                self.assertEqual(self.git, {'0.00': OLD})

    def test_upgrade_from_application_only(self):
        self.registry.build('0.00', OLD)
        old = self.registry.refs['sha-' + OLD]
        self.registry.refs.update({'0.00': old, 'latest': old})
        self.git['0.00'] = OLD
        self.head = NEW
        app = self.publish()
        self.assertEqual(app.version, '0.0.1')
        self.assertEqual(self.registry.refs['0.00'], old)
        self.assertEqual(self.registry.refs['latest'], app.digest)
        self.assertEqual(self.registry.refs[DB], self.registry.refs[DB_SHA + NEW])
        self.assertEqual(self.registry.refs[COLLAB], self.registry.refs[COLLAB_SHA + NEW])
        self.assertNotIn(DB_SHA + OLD, self.registry.refs)
        self.assertNotIn(COLLAB_SHA + OLD, self.registry.refs)
        self.assertEqual(self.git, {'0.00': OLD, '0.0.1': NEW})

    def test_upgrade_from_two_images(self):
        self.registry.build('0.00', OLD)
        self.registry.build(DB, OLD)
        app = self.registry.refs['sha-' + OLD]
        db = self.registry.refs[DB_SHA + OLD]
        self.registry.refs.update({'0.00': app, 'latest': app, DB: db})
        self.git['0.00'] = OLD
        self.head = NEW
        self.registry.fail = COLLAB
        with self.assertRaises(RuntimeError):
            self.publish()
        self.assertEqual(self.registry.refs['latest'], app)
        self.assertEqual(self.registry.refs[DB_SHA + OLD], db)
        self.assertNotIn(COLLAB_SHA + OLD, self.registry.refs)
        release = self.publish()
        self.assertEqual(release.version, '0.0.1')
        self.assertEqual(self.registry.refs['latest'], release.digest)
        self.assertEqual(self.registry.refs[COLLAB], self.registry.refs[COLLAB_SHA + NEW])
        self.assertEqual(len(self.registry.builds), 5)

    def test_new_postgres_line_keeps_existing_tags_on_retry(self):
        self.registry.build('0.0.5', OLD)
        old_app = self.registry.refs['sha-' + OLD]
        self.registry.refs.update({'0.0.5': old_app, 'latest': old_app})
        self.git['0.0.5'] = OLD
        # Historical companion tags (including an orphan) are outside
        # the current release line. Do not read, renumber or replace them.
        previous = {'postgres-17.6': 'old-db', 'postgres-17.6-sha-' + OLD: 'old-db',
                    'postgres-17.6-sha-' + '3' * 40: 'other-db'}
        self.registry.refs.update(previous)
        self.head = NEW
        self.registry.fail = 'latest'
        with self.assertRaises(RuntimeError):
            self.publish()
        self.assertEqual(self.registry.refs['latest'], old_app)
        self.assertEqual(self.registry.refs[DB], self.registry.refs[DB_SHA + NEW])
        self.assertEqual(self.registry.refs[COLLAB], self.registry.refs[COLLAB_SHA + NEW])
        release = self.publish()
        self.assertEqual(release.version, '0.0.6')
        self.assertEqual(self.registry.refs['latest'], release.digest)
        self.assertEqual(self.registry.builds, [('0.0.5', OLD), ('0.0.6', NEW), (DB, NEW), (COLLAB, NEW)])
        for tag, digest in previous.items():
            self.assertEqual(self.registry.refs[tag], digest)

    def test_failed_promotion_never_rolls_back_companion(self):
        self.publish()
        self.head = NEW
        self.registry.fail = 'latest'
        with self.assertRaises(RuntimeError):
            self.publish()
        self.head = OLD
        self.publish()
        self.assertEqual(self.registry.refs[DB], self.registry.refs[DB_SHA + NEW])
        self.assertEqual(self.registry.refs[COLLAB], self.registry.refs[COLLAB_SHA + NEW])
        self.head = NEW
        self.assertEqual(self.publish().digest, self.registry.refs['latest'])
        self.assertEqual(len(self.registry.builds), 6)

    def test_reject_database_under_collaboration_tag(self):
        self.publish()
        self.registry.refs[COLLAB_SHA + OLD] = self.registry.refs[DB]
        with self.assertRaisesRegex(ValueError, 'disagrees with index'):
            self.publish()
        self.assertEqual(len(self.registry.builds), 3)

    def test_reject_application_under_postgres_tag(self):
        app = self.publish()
        self.registry.refs[DB_SHA + OLD] = app.digest
        with self.assertRaisesRegex(ValueError, 'disagrees with index'):
            self.publish()
        self.assertEqual(len(self.registry.builds), 3)

    def test_build_uses_distinct_contexts_and_oci_labels(self):
        registry = pub.Registry('example/app')
        for version, context, prefix in [('0.00', '.', 'sha-'), (DB, 'deploy/postgres', DB_SHA),
                                         (COLLAB, 'collaboration', COLLAB_SHA)]:
            with self.subTest(version=version), patch.object(pub.subprocess, 'run') as build:
                registry.build(version, OLD)
                cmd = build.call_args.args[0]
                self.assertEqual(cmd[-1], context)
                self.assertEqual(cmd[cmd.index('--platform') + 1], 'linux/amd64,linux/arm64')
                self.assertEqual(cmd[cmd.index('--tag') + 1], registry.image + ':' + prefix + OLD)
                for label in ('version=' + version, 'revision=' + OLD):
                    self.assertIn(pub.PREFIX + label, cmd)
                    self.assertIn('index:' + pub.PREFIX + label, cmd)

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
        self.assertEqual(self.registry.refs[DB], self.registry.refs[DB_SHA + NEW])
        self.assertEqual(self.registry.refs[COLLAB], self.registry.refs[COLLAB_SHA + NEW])

    def test_late_first_attempt(self):
        self.head = NEW
        newer = self.publish()
        self.head = OLD
        older = self.publish()
        self.assertEqual(older.version, '0.0.1')
        self.assertEqual(self.registry.refs['latest'], newer.digest)
        self.assertEqual(self.registry.refs[DB], self.registry.refs[DB_SHA + NEW])
        self.assertEqual(self.registry.refs[COLLAB], self.registry.refs[COLLAB_SHA + NEW])
        self.assertNotEqual(self.registry.refs[DB], self.registry.refs[DB_SHA + OLD])
        self.assertEqual(self.registry.refs[older.version], older.digest)

    def test_fixed_tag_collision_fails_before_build(self):
        self.head = NEW
        first = self.publish()
        self.git[first.version] = OLD
        self.head = OLD
        with self.assertRaisesRegex(ValueError, 'Conflicting release'):
            self.publish()
        self.assertEqual(len(self.registry.builds), 3)
        self.assertEqual(self.registry.digest(first.version), first.digest)


if __name__ == '__main__':
    unittest.main()
