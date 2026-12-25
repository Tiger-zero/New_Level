"""Mutate disposable copies and validate them with Docker Compose itself."""
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from scripts.check_compose import CACHE, LOCAL, NAS, OFFLINE, SOURCE, check


class ComposeTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        for name in (SOURCE, OFFLINE, NAS, LOCAL, CACHE):
            file = self.root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes((ROOT / name).read_bytes())

    def reject(self, name, old, new, message):
        file = self.root / name
        original = file.read_text()
        self.assertIn(old, original)
        file.write_text(original.replace(old, new, 1))
        with self.assertRaisesRegex(ValueError, message):
            check(self.root)

    def test_public_app(self):
        self.reject(NAS, 'tiger2896/new_level:latest', 'example/other:latest', 'app image')

    def test_postgres_version(self):
        self.reject(NAS, 'postgres-18.7', 'postgres-18.8', 'postgres image')

    def test_database_volume_root(self):
        self.reject(NAS, 'pgdata:/var/lib/postgresql', 'pgdata:/var/lib/postgresql/data',
                    'postgres mounts')

    def test_local_database_volume_root(self):
        self.reject(LOCAL, './data/pgdata:/var/lib/postgresql', './data/pgdata:/var/lib/postgresql/18/docker',
                    'postgres mounts')

    def test_pull_policy(self):
        self.reject(NAS, 'pull_policy: always', 'pull_policy: missing', 'app pull_policy')

    def test_app_port(self):
        self.reject(NAS, '8923:8080', '8080:8080', '8923:8080')

    def test_exposed_database(self):
        self.reject(NAS, '    networks: [storage]', '    networks: [storage]\n    ports: ["5432:5432"]',
                    'postgres must not publish ports')

    def test_writable_credentials(self):
        self.reject(NAS, '/run/doc-auth:ro', '/run/doc-auth:rw', 'app mounts')

    def test_cache_isolation(self):
        self.reject(CACHE, '[storage]', '[web]', 'Redis image or network')

    def test_offline_drift(self):
        self.reject(OFFLINE, 'init: true', 'init: false', 'differs from compose.yaml')

    def test_local_database_path(self):
        self.reject(LOCAL, './data/pgdata:', './data/assets:', 'postgres mounts')

    def test_local_credential_path(self):
        self.reject(LOCAL, './data/db-auth:/run/doc-auth:ro', './data/other:/run/doc-auth:ro', 'app mounts')

    def test_local_writable_credentials(self):
        self.reject(LOCAL, '/run/doc-auth:ro', '/run/doc-auth:rw', 'app mounts')

    def test_prepare_cannot_read_credentials(self):
        self.reject(LOCAL, '[*assets, *backups]', '[*assets, *backups, "./data/db-auth:/run/doc-auth:ro"]',
                    'prepare mounts')

    def test_prepare_network_isolation(self):
        self.reject(LOCAL, 'network_mode: none', 'network_mode: host', 'invalid prepare service')

    def test_prepare_command(self):
        self.reject(LOCAL, 'prepare-data', 'serve', 'invalid prepare service')

    def test_preparation_must_succeed(self):
        self.reject(LOCAL, 'service_completed_successfully', 'service_started', 'wait for successful preparation')
