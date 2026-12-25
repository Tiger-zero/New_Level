"""Mutate disposable copies and validate them with Docker Compose itself."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from scripts.check_compose import APP_ENV, POSTGRES_ENV, SOURCE, check, render


class ComposeTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.file = self.root / SOURCE
        self.file.write_bytes((ROOT / SOURCE).read_bytes())

    def reject(self, old, new, message):
        original = self.file.read_text()
        self.assertIn(old, original)
        self.file.write_text(original.replace(old, new, 1))
        with self.assertRaisesRegex(ValueError, message):
            check(self.root)

    def test_unique_template(self):
        check(self.root)
        (self.root / 'docker-compose.yml').write_bytes(self.file.read_bytes())
        with self.assertRaisesRegex(ValueError, 'one deployment template'):
            check(self.root)

    def test_documentation_does_not_ship_a_second_template(self):
        examples = self.root / 'docs' / 'examples' / 'nas'
        examples.mkdir(parents=True)
        (examples / SOURCE).write_bytes(self.file.read_bytes())
        with self.assertRaisesRegex(ValueError, 'one deployment template'):
            check(self.root)

    def test_public_app(self):
        self.reject('tiger2896/new_level:latest', 'example/other:latest', 'app image')

    def test_postgres_version(self):
        self.reject('postgres-18.7', 'postgres-18.8', 'postgres image')

    def test_local_database_volume_root(self):
        self.reject('./data/pgdata:/var/lib/postgresql', './data/pgdata:/var/lib/postgresql/18/docker',
                    'postgres mounts')

    def test_pull_policy(self):
        self.reject('pull_policy: always', 'pull_policy: missing', 'app pull_policy')

    def test_postgres_pull_policy(self):
        self.reject('postgres-18.7\n    pull_policy: always', 'postgres-18.7', 'postgres pull_policy')

    def test_app_port(self):
        self.reject('8923:8080', '8080:8080', '8923:8080')

    def test_exposed_database(self):
        self.reject('\n  postgres:', '\n  postgres:\n    ports: ["5432:5432"]',
                    'postgres must not publish ports')

    def test_exposed_collaboration(self):
        self.reject('\n  collaboration:', '\n  collaboration:\n    ports: ["1234:1234"]',
                    'collaboration must not publish ports')

    def test_no_shared_database_credentials(self):
        block = '    environment:\n      COLLAB_SECRET:'
        self.reject(block, '    environment:\n      DB_PASSWORD: ""\n      COLLAB_SECRET:', 'collaboration environment')

    def test_no_embedded_collaboration_secret(self):
        self.reject('COLLAB_SECRET: ""', 'COLLAB_SECRET: "unsafe"', 'app environment')

    def test_wait_for_collaboration(self):
        self.reject('collaboration: {condition: service_healthy}', 'collaboration: {condition: service_started}',
                    'healthy collaboration')

    def test_inline_credentials(self):
        # Edit the explicit fields in all services, as in a private deployment.
        business = {'DB_NAME': 'notes', 'DB_USER': 'writer', 'DB_PASSWORD': "a@:/#?'% +"}
        admin = "other:@#"
        secret = "0123456789abcdef" * 4
        yaml = self.file.read_text()
        self.assertEqual(yaml.count('COLLAB_SECRET: ""'), 2)
        yaml = yaml.replace('COLLAB_SECRET: ""', 'COLLAB_SECRET: ' + json.dumps(secret))
        for key, value in {**business, 'POSTGRES_PASSWORD': admin}.items():
            field = key + ': ' + json.dumps(POSTGRES_ENV[key])
            self.assertEqual(yaml.count(field), 2 if key in business else 1)
            yaml = yaml.replace(field, key + ': ' + json.dumps(value))
        self.file.write_text(yaml)
        services = render(self.root)['services']
        self.assertEqual(services['app']['environment'],
                         {**business, 'PUID': '1000', 'PGID': '1000',
                          'COLLAB_URL': 'http://collaboration:1234', 'COLLAB_SECRET': secret})
        self.assertEqual(services['collaboration']['environment'], {'COLLAB_SECRET': secret})
        self.assertEqual(services['postgres']['environment'],
                         {**business, 'POSTGRES_PASSWORD': admin})

    def test_admin_password_isolated(self):
        self.reject('      PUID:', '      POSTGRES_PASSWORD: ""\n      PUID:', 'app environment')

    def test_no_embedded_credentials(self):
        self.reject('POSTGRES_PASSWORD: ""', 'POSTGRES_PASSWORD: "unsafe"', 'postgres database environment')

    def test_no_host_password(self):
        self.reject('DB_PASSWORD: ""', 'DB_PASSWORD: "${DB_PASSWORD}"', 'app environment')

    def test_default_network(self):
        self.reject('\n  postgres:', '\n  postgres:\n    network_mode: none', 'default network')

    def test_wait_for_database(self):
        self.reject('service_healthy', 'service_started', 'healthy database')

    def test_local_database_path(self):
        self.reject('./data/pgdata:', './data/assets:', 'postgres mounts')

    def test_no_credential_mount(self):
        self.reject('    volumes:', '    volumes:\n      - ./data/db-auth:/run/doc-auth:ro', 'app mounts')

    def test_local_services(self):
        self.reject('services:', 'services:\n  prepare:\n    image: busybox', 'unexpected services')

    def test_local_backup_path(self):
        self.reject('./data/app/backups:', './data/app/assets:', 'app mounts')

    def test_local_default_uid(self):
        self.reject('${PUID-1000}', '${PUID-0}', 'NAS identity defaults')

    def test_local_default_gid(self):
        self.reject('${PGID-1000}', '${PGID-1001}', 'NAS identity defaults')

    def test_local_literal_masks_export(self):
        self.reject('${PUID-1000}', '1000', 'ignored NAS identity override')

    def test_local_identity_interpolation(self):
        with patch.dict(os.environ, PUID='6001', PGID='6002'):
            for identity in [{}, {'PUID': '1111'}, {'PGID': '2222'}, {'PUID': '', 'PGID': ''},
                             {'PUID': '501', 'PGID': '20'}]:
                with self.subTest(identity=identity):
                    config = render(self.root, identity=identity)
                    self.assertEqual(config['services']['app']['environment'],
                                     {**APP_ENV, 'PUID': '1000', 'PGID': '1000', **identity})

    def test_local_bootstrap_is_pid_one(self):
        self.reject('    user: "0:0"', '    user: "0:0"\n    init: true', 'bootstrap process')

    def test_local_bootstrap_image_command(self):
        self.reject('    user: "0:0"', '    user: "0:0"\n    command: ["sh"]', 'image defaults')

    def test_local_bootstrap_capabilities(self):
        self.reject('[ALL]', '[NET_RAW]', 'bootstrap privileges')

    def test_local_bootstrap_no_extra_capabilities(self):
        self.reject('CHOWN, SETGID', 'DAC_OVERRIDE, CHOWN, SETGID', 'bootstrap privileges')

    def test_local_no_privilege_escalation(self):
        self.reject('no-new-privileges:true', 'no-new-privileges:false', 'bootstrap privileges')
