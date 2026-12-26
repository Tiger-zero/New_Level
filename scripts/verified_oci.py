"""Load one native BuildKit OCI archive and join the exact tested manifests for release."""

import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile


INDEX = 'application/vnd.oci.image.index.v1+json'
MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
LAYOUT = {'imageLayoutVersion': '1.0.0'}
ARCHES = ('amd64', 'arm64')


def _blob(desc):
    if not re.fullmatch('sha256:[0-9a-f]{64}', desc['digest']):
        raise ValueError('Invalid OCI blob digest')
    return 'blobs/sha256/' + desc['digest'][7:]


def _file(bundle, name):
    # Never extract paths, links, modes or owners supplied by a downloaded tar.
    member = bundle.getmember(name)
    if not member.isfile():
        raise ValueError(f'Not an ordinary OCI file: {name}')
    return bundle.extractfile(member)


def _json(bundle, name):
    if bundle.getmember(name).size > 4 * 1024 * 1024:
        raise ValueError(f'Oversized OCI metadata: {name}')
    with _file(bundle, name) as stream:
        return json.load(stream)


def _native(bundle, arch, sha, version, *, expected=None):
    names = bundle.getnames()
    if len(names) != len(set(names)) or _json(bundle, 'oci-layout') != LAYOUT:
        raise ValueError('Ambiguous or invalid OCI layout')
    index = _json(bundle, 'index.json')
    if index['schemaVersion'] != 2 or len(index['manifests']) != 1:
        raise ValueError('Expected one native image per OCI archive')
    ref = index['manifests'][0]
    if ref['mediaType'] != MANIFEST or (expected is not None and expected != ref['digest']):
        raise ValueError(f'Unexpected {arch} manifest, refusing to publish an untested image')
    manifest = _json(bundle, _blob(ref))
    config = _json(bundle, _blob(manifest['config']))
    platform = ref['platform']
    for obj in (platform, config):
        if arch not in ARCHES or obj['os'] != 'linux' or obj['architecture'] != arch:
            raise ValueError(f'Expected linux/{arch} in both manifest descriptor and config')
    labels = config['config']['Labels']
    if (labels.get('org.opencontainers.image.revision') != sha or
            labels.get('org.opencontainers.image.version') != version):
        raise ValueError(f'Unexpected {arch} commit or version')
    # Do not propagate BuildKit's local tag or timestamps into the release index.
    descriptor = {key: ref[key] for key in ('mediaType', 'digest', 'size', 'platform')}
    blobs = {}
    for item in [descriptor, manifest['config'], *manifest['layers']]:
        name = _blob(item)
        with _file(bundle, name) as stream:
            if (bundle.getmember(name).size != item['size'] or
                    hashlib.file_digest(stream, 'sha256').hexdigest() != item['digest'][7:]):
                raise ValueError(f'OCI blob does not match descriptor: {name}')
        blobs[name] = item['size']
    return descriptor, manifest, blobs


def _add_json(target, name, data):
    content = json.dumps(data).encode()
    member = tarfile.TarInfo(name)
    member.size = len(content)
    target.addfile(member, io.BytesIO(content))


def load(archive: Path, tag: str, arch: str, sha: str, version: str) -> str:
    """Test the original config and layers, including on Docker's classic store."""
    with tarfile.open(archive, 'r:') as bundle, tempfile.TemporaryFile() as stream:
        descriptor, manifest, blobs = _native(bundle, arch, sha, version)
        # BuildKit's OCI exporter omits manifest.json, needed by classic Docker.
        # Include both metadata formats without converting or repacking any layer.
        name = tag if '/' in tag else 'docker.io/library/' + tag
        descriptor['annotations'] = {'io.containerd.image.name': name,
                                     'org.opencontainers.image.ref.name': tag.rsplit(':', 1)[-1]}
        with tarfile.open(fileobj=stream, mode='w') as target:
            _add_json(target, 'oci-layout', LAYOUT)
            _add_json(target, 'index.json', {'schemaVersion': 2, 'mediaType': INDEX, 'manifests': [descriptor]})
            _add_json(target, 'manifest.json', [{'Config': _blob(manifest['config']), 'RepoTags': [tag],
                                                'Layers': [_blob(layer) for layer in manifest['layers']]}])
            for path, size in blobs.items():
                member = tarfile.TarInfo(path)
                member.size = size
                with _file(bundle, path) as src:
                    target.addfile(member, src)
        stream.seek(0)
        subprocess.run(['docker', 'load', '--quiet'], stdin=stream, check=True, stdout=subprocess.DEVNULL)
    # The runner's Docker API 1.48 lacks inspect --platform. Each tar has
    # one native image: containerd identifies its manifest, classic its config.
    actual = subprocess.check_output(['docker', 'image', 'inspect', '--format', '{{.Id}}', tag], text=True).strip()
    if actual not in (manifest['config']['digest'], descriptor['digest']):
        raise ValueError(f'{tag} does not match the loaded OCI image')
    return descriptor['digest']


def assemble(root: Path, service: str, sha: str, version: str, digests: dict[str, str],
             output: Path, annotations: dict[str, str]) -> None:
    """Write a two-platform layout for crane push --index, checking each test receipt."""
    if service not in ('app', 'postgres', 'collaboration') or set(digests) != set(ARCHES):
        raise ValueError('Expected a known service and both tested platforms')
    if not all(isinstance(digest, str) and digest for digest in digests.values()):
        raise ValueError('Missing tested manifest digest')
    (output / 'blobs' / 'sha256').mkdir(parents=True)
    manifests = []
    for arch in ARCHES:
        with tarfile.open(root / arch / (service + '.tar'), 'r:') as bundle:
            ref, _, blobs = _native(bundle, arch, sha, version, expected=digests[arch])
            manifests.append(ref)
            for path in blobs:
                if (output / path).exists():  # shared layer, already checked against the same digest
                    continue
                with _file(bundle, path) as src, (output / path).open('xb') as dest:
                    shutil.copyfileobj(src, dest, 1024 * 1024)
    index = {'schemaVersion': 2, 'mediaType': INDEX, 'manifests': manifests, 'annotations': annotations}
    (output / 'oci-layout').write_text(json.dumps(LAYOUT))
    (output / 'index.json').write_text(json.dumps(index, separators=(',', ':')))
