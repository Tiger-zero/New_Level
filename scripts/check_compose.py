"""Validate all single-file deployments without pulling or starting any image."""
import json
import os
from pathlib import Path
import secrets
import subprocess


SOURCE = 'compose.yaml'
OFFLINE = 'deploy/docker-compose.yml'
NAS = 'nas/docker-compose.yml'
LOCAL = 'nas/local/docker-compose.yml'
CACHE = 'deploy/compose.cache.yaml'
IMAGES = {
    NAS: {'app': 'tiger2896/new_level:latest', 'postgres': 'tiger2896/new_level:postgres-18.7'},
    OFFLINE: {'app': 'localhost/thinkflow:local', 'postgres': 'localhost/thinkflow:postgres-18.7'},
}
MOUNTS = {
    'app': {('assets', '/data/assets', False), ('backups', '/backups', False)},
    'postgres': {('pgdata', '/var/lib/postgresql', False)},
}
# Synthetic, unique inputs for rendering only. Never read production credentials.
APP_DB_ENV = {'DB_NAME': 'check_database', 'DB_USER': 'check_owner', 'DB_PASSWORD': '@:/#' + secrets.token_hex()}
POSTGRES_ENV = {**APP_DB_ENV, 'POSTGRES_PASSWORD': secrets.token_hex()}


def render(root, file, cache=False, *, identity=None, database=None):
    args = ['docker', 'compose', '--env-file', '/dev/null', '-p', 'thinkflow', '-f', file]
    if cache:
        args += ['-f', CACHE]
    # --env-file disables implicit .env loading, but exported values still win.
    env = {k: v for k, v in os.environ.items() if k not in ('PUID', 'PGID')
           and k not in POSTGRES_ENV and not k.startswith('COMPOSE_')}
    env.update(POSTGRES_ENV if database is None else database)
    if identity:
        env.update(identity)
    return json.loads(subprocess.check_output(args + ['config', '--format', 'json'], cwd=root, env=env,
                                              stderr=subprocess.PIPE))


def check_local(config, data, reference, require):
    """Validate NAS bind mounts and the Go bootstrap before normalizing the runtime."""
    services = config['services']
    require(not config.get('volumes'), 'local data must not depend on named volumes')
    paths = {'assets': 'app/assets', 'backups': 'app/backups'}
    for name, expected in MOUNTS.items():
        volumes = services[name].get('volumes', [])
        require(all(v['type'] == 'bind' and v.get('bind', {}).get('create_host_path') for v in volumes) and
                {(v['source'], v['target'], v.get('read_only', False)) for v in volumes} ==
                {(str(data / paths.get(src, src)), target, ro) for src, target, ro in expected},
                f'incorrect {name} mounts or permissions')

    # Go must be PID 1 so that no root init process survives the privilege drop.
    app = services['app']
    app_env = app.get('environment', {})
    require(app_env.pop('PUID', None) == '1000' and app_env.pop('PGID', None) == '1000',
            'invalid NAS identity defaults')
    require('init' not in app and app.pop('user', None) == '0:0', 'invalid Go bootstrap process')
    require(app.pop('cap_drop', []) == ['ALL'] and
            set(app.pop('cap_add', [])) == {'CHOWN', 'SETGID', 'SETUID'} and
            app.pop('security_opt', []) == ['no-new-privileges:true'], 'invalid bootstrap privileges')
    app['init'] = reference['services']['app']['init']

    config['volumes'] = reference['volumes']
    for name, service in services.items():
        service['volumes'] = reference['services'][name]['volumes']


def check(root):
    for file in (SOURCE, OFFLINE, NAS, LOCAL):
        def require(ok, message):
            if not ok:
                raise ValueError(f'{file} — {message}')

        config = render(root, file)
        services = config['services']
        require(services.keys() == {'app', 'postgres'}, 'unexpected services')
        app = services['app']
        ports = app.get('ports', [])
        require(len(ports) == 1 and ports[0].get('published') == '8923' and
                ports[0]['target'] == 8080 and ports[0]['protocol'] == 'tcp', 'expected TCP 8923:8080')
        require(not services['postgres'].get('ports'), 'postgres must not publish ports')
        require(app.get('depends_on', {}).get('postgres', {}).get('condition') == 'service_healthy',
                'app must wait for a healthy database')
        require(config['networks']['storage'].get('internal') and set(services['postgres']['networks']) == {'storage'},
                'postgres requires the internal storage network')

        # The cache overlay may only add Redis on the private network and its app URL.
        cached = render(root, file, cache=True)
        if file == LOCAL:
            identity = {'PUID': '1026', 'PGID': '100'}
            for cache, defaults in [(False, config), (True, cached)]:
                custom = render(root, file, cache=cache, identity=identity)
                app_env = custom['services']['app'].get('environment', {})
                require(all(app_env.get(k) == v for k, v in identity.items()), 'ignored NAS identity override')
                app_env.update(PUID='1000', PGID='1000')
                require(custom == defaults, 'invalid NAS identity defaults or unexpected changes')
        redis = cached['services'].pop('redis', {})
        require(redis.get('image') == 'redis:7-alpine' and not redis.get('ports') and
                set(redis.get('networks', {})) == {'storage'}, 'invalid Redis image or network')
        cached_app = cached['services']['app']
        require(cached_app.get('environment', {}).pop('REDIS_URL', None) == 'redis://redis:6379',
                'invalid Redis environment')
        require(cached == config, 'cache overlay changed the base deployment')

        # Validate differences before removing them from the comparison.
        if file == LOCAL:
            check_local(config, (root / file).parent / 'data', reference, require)
        require(config['volumes'].keys() == {'assets', 'backups', 'pgdata'}, 'unexpected named volumes')
        template = NAS if file == LOCAL else file
        for name, service in services.items():
            expected_env = APP_DB_ENV if name == 'app' else POSTGRES_ENV
            require(service.get('environment') == expected_env, f'incorrect {name} database environment')
            require(all(service.get(key) is None for key in ('command', 'entrypoint', 'healthcheck')),
                    f'{name} must use image defaults')
            volumes = service.get('volumes', [])
            require(all(v['type'] == 'volume' for v in volumes) and
                    {(v['source'], v['target'], v.get('read_only', False)) for v in volumes} == MOUNTS[name],
                    f'incorrect {name} mounts or permissions')
            policy = 'always' if template == NAS else None
            require(service.pop('pull_policy', None) == policy, f'unexpected {name} pull_policy')
            if file == SOURCE:
                context = root if name == 'app' else root / 'deploy/postgres'
                require(service.pop('build', {}).get('context') == str(context) and 'image' not in service,
                        f'incorrect {name} build context')
            else:
                require(service.pop('image', None) == IMAGES[template][name] and 'build' not in service,
                        f'incorrect {name} image')
        if file == SOURCE:
            reference = config
        else:
            require(config == reference, 'runtime configuration differs from compose.yaml')


if __name__ == '__main__':
    check(Path(__file__).resolve().parents[1])
    print('PASS 源码、离线包、NAS 命名卷与本地目录四种 Compose 部署及各自的 Redis 配置')
