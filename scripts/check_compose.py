"""Validate the public template with Docker Compose, without starting containers."""
import json
import os
from pathlib import Path
import subprocess


SOURCE = 'compose.yaml'
IMAGES = {'app': 'tiger2896/new_level:latest', 'postgres': 'tiger2896/new_level:postgres-18.7',
          'collaboration': 'tiger2896/new_level:collaboration'}
MOUNTS = {
    'app': {'app/assets': '/data/assets', 'app/backups': '/backups'},
    'postgres': {'pgdata': '/var/lib/postgresql'},
    'collaboration': {},
}
APP_DB_ENV = {'DB_NAME': 'thinkflow', 'DB_USER': 'thinkflow_app', 'DB_PASSWORD': ''}
POSTGRES_ENV = {**APP_DB_ENV, 'POSTGRES_PASSWORD': ''}
COLLAB_ENV = {'COLLAB_SECRET': ''}
APP_ENV = {**APP_DB_ENV, **COLLAB_ENV, 'COLLAB_URL': 'http://collaboration:1234'}


def render(root, *, identity=None):
    args = ['docker', 'compose', '--env-file', '/dev/null', '-p', 'thinkflow',
            '-f', SOURCE, 'config', '--format', 'json']
    env = {k: v for k, v in os.environ.items() if k not in ('PUID', 'PGID') and not k.startswith('COMPOSE_')}
    # Host variables must never override the values written in the YAML file.
    env.update({key: 'ignore_host_value' for key in POSTGRES_ENV | APP_ENV})
    env.update(identity or {})
    return json.loads(subprocess.check_output(args, cwd=root, env=env, stderr=subprocess.PIPE))


def require(ok, message):
    if not ok:
        raise ValueError(f'{SOURCE} — {message}')


def check(root):
    templates = {file.relative_to(root) for directory in (root, root / 'deploy', root / 'nas', root / 'collaboration', root / 'docs')
                 for suffix in ('yaml', 'yml')
                 for file in directory.glob(('' if directory == root else '**/') + f'*compose*.{suffix}')}
    require(templates == {Path(SOURCE)}, 'expected one deployment template')
    config = render(root)
    services = config['services']
    require(services.keys() == IMAGES.keys(), 'unexpected services')
    app, postgres, collaboration = services['app'], services['postgres'], services['collaboration']
    ports = app.get('ports', [])
    require(len(ports) == 1 and ports[0].get('published') == '8923' and
            ports[0]['target'] == 8080 and ports[0]['protocol'] == 'tcp', 'expected TCP 8923:8080')
    require(not postgres.get('ports'), 'postgres must not publish ports')
    require(not collaboration.get('ports'), 'collaboration must not publish ports')
    require(app.get('depends_on', {}).get('postgres', {}).get('condition') == 'service_healthy',
            'app must wait for a healthy database')
    require(app.get('depends_on', {}).get('collaboration', {}).get('condition') == 'service_healthy',
            'app must wait for a healthy collaboration service')
    require(set(config.get('networks', {})) == {'default'} and
            all(set(service.get('networks', {})) == {'default'} for service in services.values()),
            'all services must use the default network')

    require(not config.get('volumes'), 'local data must not depend on named volumes')
    for name, service in services.items():
        require(service.get('image') == IMAGES[name] and 'build' not in service, f'incorrect {name} image')
        require(service.get('pull_policy') == 'always', f'unexpected {name} pull_policy')
        require(service.get('restart') == 'unless-stopped', f'unexpected {name} restart policy')
        require(all(service.get(key) is None for key in ('command', 'entrypoint', 'healthcheck')),
                f'{name} must use image defaults')
        volumes = service.get('volumes', [])
        require(all(v['type'] == 'bind' and v.get('bind', {}).get('create_host_path')
                    and not v.get('read_only') for v in volumes) and
                {(v['source'], v['target']) for v in volumes} ==
                {(str(root / 'data' / src), dst) for src, dst in MOUNTS[name].items()},
                f'incorrect {name} mounts or permissions')

    # Go must be PID 1 so that no root init process survives the privilege drop.
    require('init' not in app and app.get('user') == '0:0', 'invalid Go bootstrap process')
    require(app.get('cap_drop') == ['ALL'] and set(app.get('cap_add', [])) == {'CHOWN', 'SETGID', 'SETUID'}
            and app.get('security_opt') == ['no-new-privileges:true'], 'invalid bootstrap privileges')
    app_env = app.get('environment', {})
    defaults = {'PUID': '1000', 'PGID': '1000'}
    require(all(app_env.get(k) == v for k, v in defaults.items()), 'invalid NAS identity defaults')
    require(app_env == {**APP_ENV, **defaults}, 'incorrect app environment')
    require(postgres.get('environment') == POSTGRES_ENV, 'incorrect postgres database environment')
    require(collaboration.get('environment') == COLLAB_ENV, 'incorrect collaboration environment')
    require(collaboration.get('cap_drop') == ['ALL'] and not collaboration.get('cap_add')
            and collaboration.get('security_opt') == ['no-new-privileges:true'], 'invalid collaboration privileges')

    identity = {'PUID': '1026', 'PGID': '100'}
    custom = render(root, identity=identity)
    app_env.update(identity)
    require(custom == config, 'ignored NAS identity override or unexpected changes')


if __name__ == '__main__':
    check(Path(__file__).resolve().parents[1])
    print('PASS Thinkflow 三容器单文件部署、数据库与协作密钥隔离、NAS 目录与账号映射')
