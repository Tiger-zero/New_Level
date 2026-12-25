"""Mutate disposable copies and validate them with Docker Compose itself."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from scripts.check_compose import APP_DB_ENV, CACHE, LOCAL, NAS, OFFLINE, POSTGRES_ENV, SOURCE, check, render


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

    def test_postgres_pull_policy(self):
        self.reject(LOCAL, 'postgres-18.7\n    pull_policy: always', 'postgres-18.7', 'postgres pull_policy')

    def test_app_port(self):
        self.reject(NAS, '8923:8080', '8080:8080', '8923:8080')

    def test_exposed_database(self):
        self.reject(NAS, '    networks: [storage]', '    networks: [storage]\n    ports: ["5432:5432"]',
                    'postgres must not publish ports')

    def test_database_settings_required(self):
        # Exported variables and implicit .env files must not hide a missing input.
        with patch.dict(os.environ, POSTGRES_ENV):
            for name in (SOURCE, OFFLINE, NAS, LOCAL):
                (self.root / name).with_name('.env').write_text(''.join(f'{k}=ignore\n' for k in POSTGRES_ENV))
                for key in POSTGRES_ENV:
                    for value in (None, ''):
                        with self.subTest(name=name, key=key, value=value):
                            settings = POSTGRES_ENV.copy()
                            if value is None:
                                del settings[key]
                            else:
                                settings[key] = value
                            with self.assertRaises(subprocess.CalledProcessError) as raised:
                                render(self.root, name, database=settings)
                            self.assertIn(key, raised.exception.stderr.decode())

    def test_admin_password_isolated(self):
        self.reject(LOCAL, '      PUID:', '      POSTGRES_PASSWORD: "${POSTGRES_PASSWORD}"\n      PUID:',
                    'app database environment')

    def test_admin_password_independent(self):
        self.reject(NAS, '${POSTGRES_PASSWORD:', '${DB_PASSWORD:', 'postgres database environment')

    def test_cache_isolation(self):
        self.reject(CACHE, '[storage]', '[web]', 'Redis image or network')

    def test_offline_drift(self):
        self.reject(OFFLINE, 'init: true', 'init: false', 'differs from compose.yaml')

    def test_local_database_path(self):
        self.reject(LOCAL, './data/pgdata:', './data/assets:', 'postgres mounts')

    def test_no_credential_mount(self):
        self.reject(LOCAL, '    volumes:', '    volumes:\n      - ./data/db-auth:/run/doc-auth:ro', 'app mounts')

    def test_app_password_supplied(self):
        self.reject(SOURCE, '${DB_PASSWORD:?请填写 DB_PASSWORD}', 'fixed', 'app database environment')

    def test_local_services(self):
        self.reject(LOCAL, 'services:', 'services:\n  prepare:\n    image: busybox', 'unexpected services')

    def test_local_backup_path(self):
        self.reject(LOCAL, './data/app/backups:', './data/app/assets:', 'app mounts')

    def test_local_default_uid(self):
        self.reject(LOCAL, '${PUID-1000}', '${PUID-0}', 'NAS identity defaults')

    def test_local_default_gid(self):
        self.reject(LOCAL, '${PGID-1000}', '${PGID-1001}', 'NAS identity defaults')

    def test_local_literal_masks_export(self):
        self.reject(LOCAL, '${PUID-1000}', '1000', 'ignored NAS identity override')

    def test_local_identity_interpolation(self):
        with patch.dict(os.environ, PUID='6001', PGID='6002'):
            for identity in [{}, {'PUID': '1111'}, {'PGID': '2222'}, {'PUID': '', 'PGID': ''},
                             {'PUID': '501', 'PGID': '20'}]:
                with self.subTest(identity=identity):
                    config = render(self.root, LOCAL, identity=identity)
                    self.assertEqual(config['services']['app']['environment'],
                                     {**APP_DB_ENV, 'PUID': '1000', 'PGID': '1000', **identity})

    def test_cache_cannot_change_identity(self):
        self.reject(CACHE, '      REDIS_URL:', '      PGID: "0"\n      REDIS_URL:', 'cache overlay changed')

    def test_local_bootstrap_is_pid_one(self):
        self.reject(LOCAL, '    user: "0:0"', '    user: "0:0"\n    init: true', 'bootstrap process')

    def test_local_bootstrap_image_command(self):
        self.reject(LOCAL, '    user: "0:0"', '    user: "0:0"\n    command: ["sh"]', 'image defaults')

    def test_local_bootstrap_capabilities(self):
        self.reject(LOCAL, '[ALL]', '[NET_RAW]', 'bootstrap privileges')

    def test_local_bootstrap_no_extra_capabilities(self):
        self.reject(LOCAL, 'CHOWN, SETGID', 'DAC_OVERRIDE, CHOWN, SETGID', 'bootstrap privileges')

    def test_local_no_privilege_escalation(self):
        self.reject(LOCAL, 'no-new-privileges:true', 'no-new-privileges:false', 'bootstrap privileges')
