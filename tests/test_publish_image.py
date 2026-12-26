"""Run with python3 -m unittest discover -s tests -p test_publish_image.py."""
import hashlib
import json
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event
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


def native_digest(service, sha, arch):
    return 'sha256:' + hashlib.sha256(f'{service}-{sha}-{arch}'.encode()).hexdigest()


def index(annotations, digests):
    return {'annotations': annotations, 'manifests': [
        {'digest': digest, 'platform': {'os': 'linux', 'architecture': arch}}
        for arch, digest in sorted(digests.items())]}


class Registry(pub.Registry):
    """Fake network I/O while retaining the real OCI release parser."""

    def __init__(self):
        super().__init__('example/app')
        self.refs = {}
        self.indexes = {}
        self.uploads = []
        self.assigned = []
        self.verified = []
        self.fail = None

    def tags(self):
        return set(self.refs)

    def digest(self, tag):
        return self.refs.get(tag)

    def manifest(self, digest):
        return self.indexes[digest]

    def verify(self, release):
        assert self.release(release.digest) == release
        self.verified.append(release.digest)

    def legacy(self, version, sha):
        service = next((s for s, tag in pub.TAGS.items() if tag == version), 'app')
        data = index({pub.PREFIX + 'version': version, pub.PREFIX + 'revision': sha},
                     {arch: native_digest(service, sha, arch) for arch in pub.PLATFORMS})
        self._store(pub.fixed(service, sha), data)

    def upload(self, directory, tag):
        data = json.loads((directory / 'index.json').read_text())
        assert pub.BUNDLE in data['annotations']
        self._store(tag, data)

    def _store(self, tag, data):
        assert tag not in self.refs
        digest = 'sha256:' + hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()
        self.indexes[digest] = data
        release = self.release(digest)
        self.uploads.append((release.version, release.sha))
        self.refs[tag] = digest
        if self.fail == tag:
            self.fail = None
            raise RuntimeError('injected failure after index push')

    def assign(self, tag, digest, *, mutable=False):
        if self.refs.get(tag) == digest:
            return
        if self.fail == tag:
            self.fail = None
            raise RuntimeError('injected tag failure')
        if not mutable and tag in self.refs:
            raise ValueError('fixed tag collision')
        self.assigned.append(tag)
        self.refs[tag] = digest


class PrepareTest(unittest.TestCase):
    def test_prefetch_overlaps_prepare_and_rechecks_identity(self):
        digest = native_digest('postgres', OLD, 'index')
        plan = {'images': {s: dict(sha=OLD, version=tag, digest=digest if s == 'postgres' else '')
                           for s, tag in pub.TAGS.items()}}
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        started, loading = Event(), Event()
        pulls = []

        def docker(args, check, timeout=None):
            if args[1] == 'pull':
                pulls.append(args)
                self.assertTrue(timeout)
                started.set()
                self.assertTrue(loading.wait(5))
            else:
                self.assertEqual(args, ['docker', 'tag', 'example/app@' + digest, pub.SMOKE['postgres']])

        def load(*args):
            loading.set()
            return native_digest('app', OLD, 'amd64')

        invalid = json.dumps([dict(Os='linux', Architecture='amd64', Config={'Labels': {}})])
        with patch.object(pub.subprocess, 'run', docker), patch.object(pub.verified_oci, 'load', load), \
                patch.object(pub, 'run', return_value=invalid), patch.object(pub, 'print', create=True), \
                ThreadPoolExecutor(max_workers=1) as pool:
            warming = pool.submit(pub.prefetch, plan, 'example/app', root, 'amd64')
            self.assertTrue(started.wait(5))
            with self.assertRaisesRegex(ValueError, 'postgres identity mismatch'):
                pub.prepare(plan, 'example/app', root, 'amd64')
            warming.result()
        self.assertEqual(pulls, [['docker', 'pull', '--platform', 'linux/amd64', 'example/app@' + digest]])
        self.assertFalse((root / 'amd64/tested.json').exists())

    def test_failed_prefetch_retries_only_the_missing_companion(self):
        plan = {'images': {s: dict(digest=native_digest(s, OLD, 'index')) for s in pub.TAGS}}
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        pg, collab = [plan['images'][s]['digest'] for s in ('postgres', 'collaboration')]
        pulls = []

        def docker(args, check, timeout=None):
            self.assertEqual(args[1], 'pull')
            pulls.append(args[-1])
            if timeout and args[-1] == 'example/app@' + pg:
                raise subprocess.TimeoutExpired(args, timeout)

        with patch.object(pub.subprocess, 'run', docker), patch.object(pub, 'print', create=True):
            with self.assertRaises(subprocess.TimeoutExpired):
                pub.prefetch(plan, 'example/app', root, 'amd64')
            for digest in (pg, collab):
                pub.pull_pinned('example/app', digest, root, 'amd64')
            self.assertCountEqual(pulls, ['example/app@' + digest for digest in (pg, collab, pg)])
            pub.pull_pinned('example/app', collab, root, 'arm64')
            pub.pull_pinned('another/app', collab, root, 'amd64')
            self.assertEqual(pulls[3:], ['example/app@' + collab, 'another/app@' + collab])
            with self.assertRaisesRegex(ValueError, 'Invalid pinned'):
                pub.pull_pinned('example/app', 'latest', root, 'amd64')

    def test_parallel_load_waits_for_both_pinned_images_and_checks_identity(self):
        plan = {'images': {service: dict(sha=OLD, version=tag, digest=(
            '' if service == 'app' else native_digest(service, OLD, 'index')))
            for service, tag in pub.TAGS.items()}}
        started = Barrier(3, timeout=5)

        def docker(args, check, timeout=None):
            self.assertTrue(check)
            if args[1] == 'pull':
                started.wait()
            else:
                self.assertEqual(args[1], 'tag')

        def load(*args):
            started.wait()
            return native_digest('app', OLD, 'amd64')

        def inspect(*args):
            service = next(name for name, value in pub.SMOKE.items() if value == args[-1])
            labels = {pub.PREFIX + 'revision': OLD, pub.PREFIX + 'version': pub.TAGS[service]}
            if invalid and service == 'collaboration':
                labels[pub.PREFIX + 'revision'] = NEW
            return json.dumps([dict(Os='linux', Architecture='amd64', Config={'Labels': labels})])

        with patch.object(pub.verified_oci, 'load', load), patch.object(pub.subprocess, 'run', docker), \
                patch.object(pub, 'run', inspect), patch.object(pub, 'print', create=True):
            for invalid in (False, True):
                with tempfile.TemporaryDirectory() as tmp:
                    receipt = Path(tmp) / 'amd64/tested.json'
                    if invalid:
                        with self.assertRaisesRegex(ValueError, 'identity mismatch'):
                            pub.prepare(plan, 'example/app', Path(tmp), 'amd64')
                        self.assertFalse(receipt.exists())
                    else:
                        pub.prepare(plan, 'example/app', Path(tmp), 'amd64')
                        self.assertEqual(json.loads(receipt.read_text())['digests'], {
                            s: item['digest'] or native_digest(s, OLD, 'amd64') for s, item in plan['images'].items()})


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        self.registry = Registry()
        self.git = {}
        self.head = OLD
        self.fail_git = False
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.changed = set(pub.TAGS)
        self.bases = {'app': 'sha256:' + 'a' * 64, 'postgres': '', COLLAB: 'sha256:' + 'c' * 64}
        self.enterContext(patch.object(pub.image_inputs, 'changed', lambda service, sha: service in self.changed))
        self.enterContext(patch.object(pub.image_inputs, 'base_fingerprint', self.bases.__getitem__))
        self.enterContext(patch.object(pub.image_inputs, 'compatible_legacy_base', return_value=True))
        self.enterContext(patch.object(pub.verified_oci, 'assemble', self.assemble))
        self.enterContext(patch.object(pub, 'print', create=True))
        self.enterContext(patch.object(pub, 'git_versions', lambda: self.git.copy()))
        self.enterContext(patch.object(pub, 'run', self.read_git))
        self.enterContext(patch.object(pub.subprocess, 'run', self.push_git))

    def test_registry_reads_overlap_and_network_failure_stops_planning(self):
        started = Barrier(3, timeout=5)

        def lookup(tag):
            if tag in pub.TAGS.values():
                started.wait()
            if tag == pub.fixed('collaboration', OLD):
                raise RuntimeError('registry unavailable')
            return None

        with patch.object(self.registry, 'digest', lookup), self.assertRaisesRegex(RuntimeError, 'registry unavailable'):
            self.candidate()
        self.assertEqual(self.registry.uploads, [])
        self.assertEqual(self.registry.assigned, [])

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

    def assemble(self, root, service, sha, version, digests, output, annotations):
        self.assertEqual(root, self.root)
        self.assertEqual(sha, self.head)
        self.assertEqual(annotations[pub.PREFIX + 'revision'], sha)
        self.assertEqual(annotations[pub.PREFIX + 'version'], version)
        self.assertEqual(digests, {a: native_digest(service, sha, a) for a in pub.PLATFORMS})
        output.mkdir(parents=True, exist_ok=True)
        (output / 'index.json').write_text(json.dumps(index(annotations, digests)))

    def candidate(self, **options):
        plan = pub.select(self.registry, self.head, **options)
        # Use the real receipt reader; both native jobs report the same plan
        # and either the tested native manifest or the pinned upstream index.
        for arch in pub.PLATFORMS:
            digests = {s: item['digest'] or native_digest(s, item['sha'], arch)
                       for s, item in plan['images'].items()}
            targets = ['arm64'] if arch == 'arm64' else ['receipt-core', 'receipt-features', 'receipt-deployment']
            for target in targets:
                path = self.root / target
                path.mkdir(exist_ok=True)
                (path / 'tested.json').write_text(json.dumps({'arch': arch, 'digests': digests, 'plan': plan}))
        return plan

    def publish(self, **options):
        return pub.publish(self.registry, self.candidate(**options), self.root)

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
        self.assertEqual(len(self.registry.uploads), 3)
        self.assertEqual(self.git[previous.version], OLD)

    def test_numbering(self):
        self.assertEqual(pub.next_version([]), '0.00')
        self.assertEqual(pub.next_version(['0.00']), '0.0.1')
        self.assertEqual(pub.next_version(['0.0.9', '0.0.2', '0.00']), '0.0.10')
        self.assertEqual(pub.next_version(['0.0.99', '0.0.100']), '0.0.101')

    def test_repeat_same_commit(self):
        first = self.publish()
        self.assertEqual(self.publish(), first)
        self.assertEqual(self.registry.uploads, [('0.00', OLD), (DB, OLD), (COLLAB, OLD)])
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
                self.assertEqual(self.registry.uploads, [('0.00', OLD), (DB, OLD), (COLLAB, OLD)])
                self.assertEqual(resumed.version, '0.00')
                db = self.registry.refs[DB_SHA + OLD]
                collab = self.registry.refs[COLLAB_SHA + OLD]
                self.assertEqual(self.registry.refs, {'latest': resumed.digest, '0.00': resumed.digest,
                                                      'sha-' + OLD: resumed.digest, DB: db, DB_SHA + OLD: db,
                                                      COLLAB: collab, COLLAB_SHA + OLD: collab})
                self.assertEqual(self.git, {'0.00': OLD})

    def test_upgrade_from_application_only(self):
        self.registry.legacy('0.00', OLD)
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
        self.registry.legacy('0.00', OLD)
        self.registry.legacy(DB, OLD)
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
        self.assertEqual(len(self.registry.uploads), 5)

    def test_new_postgres_line_keeps_existing_tags_on_retry(self):
        self.registry.legacy('0.0.5', OLD)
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
        self.assertEqual(self.registry.uploads, [('0.0.5', OLD), ('0.0.6', NEW), (DB, NEW), (COLLAB, NEW)])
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
        self.assertEqual(len(self.registry.uploads), 6)

    def test_reject_database_under_collaboration_tag(self):
        self.publish()
        self.registry.refs[COLLAB_SHA + OLD] = self.registry.refs[DB]
        with self.assertRaisesRegex(ValueError, 'disagrees with index'):
            self.publish()
        self.assertEqual(len(self.registry.uploads), 3)

    def test_reject_application_under_postgres_tag(self):
        app = self.publish()
        self.registry.refs[DB_SHA + OLD] = app.digest
        with self.assertRaisesRegex(ValueError, 'disagrees with index'):
            self.publish()
        self.assertEqual(len(self.registry.uploads), 3)

    def test_upload_transfers_verified_index_without_rebuilding(self):
        registry = pub.Registry('example/app')
        data = b'{"schemaVersion":2}'
        (self.root / 'index.json').write_bytes(data)
        digest = 'sha256:' + hashlib.sha256(data).hexdigest()
        tag = 'sha-' + OLD
        with patch.object(registry, 'digest', side_effect=[None, digest]), patch.object(pub.subprocess, 'run') as push:
            registry.upload(self.root, tag)
            push.assert_called_once_with(['crane', 'push', '--index', str(self.root), 'example/app:' + tag], check=True)
        with patch.object(registry, 'digest', side_effect=[None, 'sha256:' + '0' * 64]), patch.object(pub.subprocess, 'run'):
            with self.assertRaisesRegex(ValueError, 'Published index differs'):
                registry.upload(self.root, tag)

    def test_app_only_reuses_both_services(self):
        self.publish()
        old = self.registry.refs.copy()
        self.head, self.changed = NEW, {'app'}
        self.registry.assigned.clear()
        app = self.publish()
        self.assertEqual(self.registry.uploads[3:], [('0.0.1', NEW)])
        self.assertEqual(self.registry.assigned, ['0.0.1', 'latest'])
        self.assertEqual(json.loads(app.bundle)['sources'], {'app': NEW, 'postgres': OLD, COLLAB: OLD})
        for tag in (DB, COLLAB):
            self.assertNotIn(tag + '-sha-' + NEW, self.registry.refs)
            self.assertEqual(self.registry.refs[tag], old[tag])
            self.assertIn(old[tag], self.registry.verified[3:])

    def test_all_reused_checks_every_image_without_reserving_a_version(self):
        app = self.publish()
        old = self.registry.refs.copy()
        self.registry.assigned.clear()
        self.registry.verified.clear()
        self.head = NEW
        self.changed.clear()
        self.assertEqual(self.publish(), app)
        self.assertCountEqual(self.registry.verified, [old[tag] for tag in pub.TAGS.values()])
        self.assertEqual(self.registry.refs, old)
        self.assertFalse(self.registry.assigned)
        self.assertEqual(self.git, {'0.00': OLD})
        self.changed.add('app')
        self.assertEqual(self.publish().version, '0.0.1')

    def test_companion_only_retains_app_identity_on_retry(self):
        app = self.publish()
        self.head, self.changed = NEW, {COLLAB}
        self.registry.assigned.clear()
        self.fail_git = True
        with self.assertRaisesRegex(RuntimeError, 'Git failure'):
            self.publish()
        self.assertEqual(self.publish(), app)
        self.assertEqual(self.registry.uploads[3:], [(COLLAB, NEW)])
        self.assertNotIn('sha-' + NEW, self.registry.refs)
        self.assertEqual(self.registry.refs['0.0.1'], app.digest)
        self.assertCountEqual(self.registry.assigned, ['0.0.1', COLLAB])
        self.assertEqual(self.git, {'0.00': OLD, '0.0.1': NEW})
        self.head = OLD
        self.publish()
        self.assertEqual(self.registry.refs[COLLAB], self.registry.refs[COLLAB_SHA + NEW])

    def test_mixed_retry_keeps_original_image_selection(self):
        self.publish()
        self.head, self.changed = NEW, {'app', 'postgres'}
        self.registry.fail = 'sha-' + NEW
        with self.assertRaisesRegex(RuntimeError, 'index push'):
            self.publish()
        self.changed = set(pub.TAGS)
        app = self.publish()
        self.assertEqual(self.registry.uploads[3:], [('0.0.1', NEW), (DB, NEW)])
        self.assertEqual(json.loads(app.bundle)['sources'], {'app': NEW, 'postgres': NEW, COLLAB: OLD})
        self.assertEqual(self.registry.refs[COLLAB], self.registry.refs[COLLAB_SHA + OLD])

    def test_rerun_failed_job_uses_original_receipts(self):
        plan = self.candidate()
        self.registry.fail = DB_SHA + OLD
        with self.assertRaisesRegex(RuntimeError, 'index push'):
            pub.publish(self.registry, plan, self.root)
        pub.publish(self.registry, plan, self.root)
        self.assertEqual(self.registry.uploads, [('0.00', OLD), (DB, OLD), (COLLAB, OLD)])
        self.assertEqual(self.git, {'0.00': OLD})

    def test_rerun_rejects_different_native_manifest(self):
        plan = self.candidate()
        self.registry.fail = 'sha-' + OLD
        with self.assertRaisesRegex(RuntimeError, 'index push'):
            pub.publish(self.registry, plan, self.root)
        # A fixed index was pushed before failure. Different native receipts
        # cannot be promoted under its identity even for the same revision.
        receipt_path = self.root / 'arm64' / 'tested.json'
        receipt = json.loads(receipt_path.read_text())
        receipt['digests']['app'] = native_digest('app', NEW, 'arm64')
        receipt_path.write_text(json.dumps(receipt))
        with self.assertRaisesRegex(ValueError, 'platforms differ'):
            pub.publish(self.registry, plan, self.root)
        self.assertNotIn('latest', self.registry.refs)
        self.assertFalse(self.git)

    def test_compose_pins_each_service_to_its_actual_source(self):
        self.publish()
        self.head, self.changed = NEW, {'postgres'}
        plan = self.candidate()
        pub.publish(self.registry, plan, self.root)
        self.assertEqual(self.registry.uploads[3:], [(DB, NEW)])
        output = self.root / 'docker-compose.yml'
        pins = {'app': 'sha-' + OLD, 'postgres': DB_SHA + NEW, COLLAB: COLLAB_SHA + OLD}
        services = {}
        for service, tag in pins.items():
            services[service] = {
                'image': f'{self.registry.image}:{tag}@{self.registry.refs[tag]}',
                'environment': {'DB_PASSWORD': '', 'POSTGRES_PASSWORD': '', 'COLLAB_SECRET': ''},
            }
        with patch.object(pub, 'run', return_value=json.dumps({'services': services})):
            pub.pin_compose(self.registry, plan, output)
        images = [line.strip()[7:] for line in output.read_text().splitlines() if line.strip().startswith('image: ')]
        self.assertCountEqual(images, [config['image'] for config in services.values()])

    def test_force_on_new_commit_and_immutable_retry(self):
        self.publish()
        self.changed.clear()
        self.assertTrue(all(i['digest'] for i in self.candidate(force=True)['images'].values()))
        self.assertFalse(any(i['digest'] for i in self.candidate(force=True, check_only=True)['images'].values()))
        self.head = NEW
        self.assertFalse(any(i['digest'] for i in self.candidate(force=True)['images'].values()))

    def test_missing_fixed_tag_and_changed_base_require_new_candidates(self):
        self.publish()
        self.head = NEW
        self.changed.clear()
        self.bases[COLLAB] = 'sha256:' + 'd' * 64
        del self.registry.refs[DB_SHA + OLD]
        images = self.candidate()['images']
        self.assertEqual(images['app']['digest'], self.registry.refs['latest'])
        self.assertEqual(images[COLLAB]['digest'], '')
        self.assertEqual(images['postgres']['digest'], '')

    def test_legacy_indexes_support_selective_upgrade_then_old_retry(self):
        for version in ('0.00', DB, COLLAB):
            self.registry.legacy(version, OLD)
        self.git['0.00'] = OLD
        self.registry.refs['0.00'] = self.registry.refs['sha-' + OLD]
        for service, tag in pub.TAGS.items():
            self.registry.refs[tag] = self.registry.refs[pub.fixed(service, OLD)]
        self.head, self.changed = NEW, {'app'}
        app = self.publish()
        self.assertEqual(self.registry.uploads[3:], [('0.0.1', NEW)])
        self.head = OLD
        self.assertEqual(self.publish().version, '0.00')
        self.assertEqual(self.registry.refs['latest'], app.digest)

    def test_incomplete_or_mixed_parallel_checks_stop_upload(self):
        for group in ('core', 'features', 'deployment'):
            with self.subTest(group=group):
                plan = self.candidate()
                path = self.root / ('receipt-' + group) / 'tested.json'
                receipt = json.loads(path.read_text())
                path.unlink()
                with self.assertRaises(FileNotFoundError):
                    pub.publish(self.registry, plan, self.root)
                receipt['digests']['app'] = native_digest('app', NEW, 'amd64')
                path.write_text(json.dumps(receipt))
                with self.assertRaisesRegex(ValueError, 'tested different images'):
                    pub.publish(self.registry, plan, self.root)
                self.assertFalse(self.registry.uploads)
                self.assertFalse(self.git)

    def test_receipt_substitution_stops_upload(self):
        plan = self.candidate()
        path = self.root / 'arm64' / 'tested.json'
        receipt = json.loads(path.read_text())
        receipt['plan']['commit'] = NEW
        path.write_text(json.dumps(receipt))
        with self.assertRaisesRegex(ValueError, 'not from this release plan'):
            pub.publish(self.registry, plan, self.root)
        self.assertFalse(self.registry.uploads)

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
        self.assertEqual(len(self.registry.uploads), 3)
        self.assertEqual(self.registry.digest(first.version), first.digest)


if __name__ == '__main__':
    unittest.main()
