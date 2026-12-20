"""Validate all single-file deployments without pulling or starting any image."""
import json
from pathlib import Path
import subprocess


SOURCE = 'compose.yaml'
OFFLINE = 'deploy/docker-compose.yml'
NAS = 'nas/docker-compose.yml'
CACHE = 'deploy/compose.cache.yaml'
IMAGES = {
    NAS: {'app': 'tiger2896/new_level:latest', 'postgres': 'tiger2896/new_level:postgres-17.6'},
    OFFLINE: {'app': 'localhost/jiance:local', 'postgres': 'localhost/jiance:postgres-17.6'},
}
MOUNTS = {
    'app': {('db-auth', '/run/doc-auth', True), ('assets', '/data/assets', False), ('backups', '/backups', False)},
    'postgres': {('db-auth', '/run/doc-auth', False), ('pgdata', '/var/lib/postgresql/data', False)},
}


def render(root, file, cache=False):
    args = ['docker', 'compose', '--env-file', '/dev/null', '-p', 'jiance', '-f', file]
    if cache:
        args += ['-f', CACHE]
    return json.loads(subprocess.check_output(args + ['config', '--format', 'json'], cwd=root))


def check(root):
    for file in (SOURCE, OFFLINE, NAS):
        def require(ok, message):
            if not ok:
                raise ValueError(f'{file} — {message}')

        config = render(root, file)
        services = config['services']
        require(services.keys() == {'app', 'postgres'}, 'expected app and postgres')
        app = services['app']
        ports = app.get('ports', [])
        require(len(ports) == 1 and ports[0].get('published') == '8923' and
                ports[0]['target'] == 8080 and ports[0]['protocol'] == 'tcp', 'expected TCP 8923:8080')
        require(not services['postgres'].get('ports'), 'postgres must not publish ports')
        require(app.get('depends_on', {}).get('postgres', {}).get('condition') == 'service_healthy',
                'app must wait for a healthy database')
        require(config['networks']['storage'].get('internal') and set(services['postgres']['networks']) == {'storage'},
                'postgres requires the internal storage network')
        require(config['volumes'].keys() == {'db-auth', 'assets', 'backups', 'pgdata'}, 'unexpected named volumes')

        # The cache overlay may only add Redis on the private network and its app URL.
        cached = render(root, file, cache=True)
        redis = cached['services'].pop('redis', {})
        require(redis.get('image') == 'redis:7-alpine' and not redis.get('ports') and
                set(redis.get('networks', {})) == {'storage'}, 'invalid Redis image or network')
        require(cached['services']['app'].pop('environment', None) == {'REDIS_URL': 'redis://redis:6379'},
                'invalid Redis environment')
        require(cached == config, 'cache overlay changed the base deployment')

        # Validate differences before removing them from the comparison.
        for name, service in services.items():
            require(all(service.get(key) is None for key in ('command', 'entrypoint', 'healthcheck', 'environment')),
                    f'{name} must use image defaults')
            volumes = service.get('volumes', [])
            require(all(v['type'] == 'volume' for v in volumes) and
                    {(v['source'], v['target'], v.get('read_only', False)) for v in volumes} == MOUNTS[name],
                    f'incorrect {name} mounts or permissions')
            policy = 'always' if file == NAS and name == 'app' else None
            require(service.pop('pull_policy', None) == policy, f'unexpected {name} pull_policy')
            if file == SOURCE:
                context = root if name == 'app' else root / 'deploy/postgres'
                require(service.pop('build', {}).get('context') == str(context) and 'image' not in service,
                        f'incorrect {name} build context')
            else:
                require(service.pop('image', None) == IMAGES[file][name] and 'build' not in service,
                        f'incorrect {name} image')
        if file == SOURCE:
            reference = config
        else:
            require(config == reference, 'runtime configuration differs from compose.yaml')


if __name__ == '__main__':
    check(Path(__file__).resolve().parents[1])
    print('PASS 源码、离线包和公开 NAS 三种 Compose 部署及各自的 Redis 配置')
