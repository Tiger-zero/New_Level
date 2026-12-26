"""Exercise native OCI import and publication without a daemon or external registry."""
import hashlib
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from scripts import verified_oci as oci


SHA = 'a' * 40
VERSION = '0.0.17'
LABELS = {'org.opencontainers.image.revision': SHA, 'org.opencontainers.image.version': VERSION}


def native(root, arch, *, bad_config=False, bad_layer=False, symlink=False):
    """Build a tiny OCI fixture with a shared layer across both platforms."""
    path = root / arch / 'app.tar'
    path.parent.mkdir(exist_ok=True)
    with tarfile.open(path, 'w') as bundle:
        def write(name, data, link=False):
            member = tarfile.TarInfo(name)
            if link:
                member.type = tarfile.SYMTYPE
                member.linkname = '../../outside'
                bundle.addfile(member)
            else:
                member.size = len(data)
                bundle.addfile(member, io.BytesIO(data))

        def put(data, *, corrupt=False):
            digest = hashlib.sha256(data).hexdigest()
            write('blobs/sha256/' + digest, b'x' * len(data) if corrupt else data)
            return {'digest': 'sha256:' + digest, 'size': len(data)}

        layer = put(b'common-layer', corrupt=bad_layer)
        platform = {'architecture': arch, 'os': 'linux'}
        config = put(json.dumps({**platform, 'config': {'Labels': LABELS}}).encode(), corrupt=bad_config)
        ref = put(json.dumps({'config': config, 'layers': [layer]}).encode())
        ref.update(platform=platform, mediaType=oci.MANIFEST, annotations={'local': 'test'})
        write('index.json', json.dumps({'schemaVersion': 2, 'manifests': [ref]}).encode(), symlink)
        write('oci-layout', json.dumps(oci.LAYOUT).encode())
    return ref['digest'], config['digest']


class VerifiedOCITest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.out = self.root / 'layout'
        self.archive = self.root / 'amd64' / 'app.tar'
        self.digests = {arch: native(self.root, arch)[0] for arch in oci.ARCHES}

    def assemble(self):
        oci.assemble(self.root, 'app', SHA, VERSION, self.digests, self.out, LABELS)

    def test_assembly_preserves_tested_bytes_and_shared_layers(self):
        self.assemble()
        index = json.loads((self.out / 'index.json').read_bytes())
        self.assertEqual(index['annotations'], LABELS)
        self.assertEqual(len(list((self.out / 'blobs' / 'sha256').iterdir())), 5)
        self.assertEqual(len(index['manifests']), 2)
        for ref in index['manifests']:
            arch = ref['platform']['architecture']
            self.assertEqual(self.digests[arch], ref['digest'])
            self.assertNotIn('annotations', ref)
            with tarfile.open(self.root / arch / 'app.tar') as bundle:
                for name in bundle.getnames():
                    if name.startswith('blobs/'):
                        self.assertEqual(bundle.extractfile(name).read(), (self.out / name).read_bytes())

    def test_receipt_mismatch_or_missing_platform_blocks_publication(self):
        self.digests.pop('arm64')
        with self.assertRaises(ValueError):
            self.assemble()
        self.digests['arm64'] = self.digests['amd64']
        with self.assertRaisesRegex(ValueError, 'untested'):
            self.assemble()
        self.assertFalse((self.out / 'index.json').exists())

    def test_import_verifies_image_identity_in_both_docker_stores(self):
        manifest, config = native(self.root, 'amd64')

        def check_import(command, *, stdin, **kwargs):
            self.assertEqual(command[:2], ['docker', 'load'])
            with tarfile.open(fileobj=stdin) as bundle:
                legacy = json.load(bundle.extractfile('manifest.json'))[0]
                self.assertEqual(legacy['RepoTags'], ['example:smoke'])
                self.assertEqual(legacy['Config'], 'blobs/sha256/' + config[7:])
                index = json.load(bundle.extractfile('index.json'))
                self.assertEqual(index['manifests'][0]['digest'], manifest)

        with patch.object(oci.subprocess, 'run', check_import), patch.object(oci.subprocess, 'check_output') as inspect:
            for identity in (manifest, config):
                inspect.return_value = identity
                self.assertEqual(oci.load(self.archive, 'example:smoke', 'amd64', SHA, VERSION), manifest)
            inspect.return_value = 'sha256:' + 'b' * 64
            with self.assertRaisesRegex(ValueError, 'does not match'):
                oci.load(self.archive, 'example:smoke', 'amd64', SHA, VERSION)

    @patch.object(oci.subprocess, 'run')
    def test_reject_mismatched_labels_platform_and_corruption_before_import(self, docker):
        for arch, sha, version in [('arm64', SHA, VERSION), ('amd64', 'b' * 40, VERSION), ('amd64', SHA, '0.0.18')]:
            with self.assertRaises(ValueError):
                oci.load(self.archive, 'example:smoke', arch, sha, version)
        for option in ('bad_layer', 'bad_config', 'symlink'):
            with self.subTest(option=option), self.assertRaises(ValueError):
                native(self.root, 'amd64', **{option: True})
                oci.load(self.archive, 'example:smoke', 'amd64', SHA, VERSION)
        docker.assert_not_called()
