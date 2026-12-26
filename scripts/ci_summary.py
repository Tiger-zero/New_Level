"""Report timings for this attempt only. Reporting never gates publication."""
from datetime import datetime
import json
import os
from pathlib import Path
import time
from urllib.request import Request, urlopen


def api(url):
    request = Request(url, headers={'Authorization': 'Bearer ' + os.environ['GITHUB_TOKEN']})
    with urlopen(request, timeout=5) as response:
        return json.load(response)


def timestamp(value):
    return int(datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp())


def label(name):
    return '`' + ' '.join(name.split()).replace('`', '′').replace('|', '｜') + '`'


def summary(run, jobs):
    # created_at on a rerun still belongs to the original attempt.
    attempt = run['run_attempt']
    origin = timestamp(run['created_at'] if attempt == 1 else run['run_started_at'])
    events, rows = [], []
    for job in jobs:
        status = job.get('conclusion') or job['status']
        offset = elapsed = slow = '—'
        if status != 'skipped' and job.get('started_at') and job.get('completed_at'):
            start, end = timestamp(job['started_at']), timestamp(job['completed_at'])
            offset, elapsed = f'+{start - origin}s', f'{end - start}s'
            events.extend([(start, 1), (end, -1)])
            steps = [(timestamp(s['completed_at']) - timestamp(s['started_at']), s['name'])
                     for s in job.get('steps', []) if s.get('started_at') and s.get('completed_at')
                     and s.get('conclusion') != 'skipped']
            if steps:
                seconds, name = max(steps)
                slow = f'{label(name)} ({seconds}s)'
        rows.append(f"| {label(job['name'])} | {status} | {offset} | {elapsed} | {slow} |")

    # A three-way overlap is still a single interval of wall time.
    active = overlap = 0
    last = origin
    for at, delta in sorted(events):
        if active >= 2:
            overlap += at - last
        active += delta
        last = at
    minutes, seconds = divmod(last - origin, 60)
    return '\n'.join([
        f'## 第 {attempt} 次尝试 · 耗时统计',
        f'从本次触发到最后一个已完成任务共 **{minutes} 分 {seconds} 秒**，其中至少两个任务同时运行 **{overlap} 秒**。',
        '含排队等待，不含统计任务和跳过的任务。', '',
        '| 任务 | 结果 | 启动时间 | 用时 | 最慢步骤 |',
        '|---|---|---:|---:|---|', *rows, '',
    ])


def report():
    env = os.environ
    base = (f"{env['GITHUB_API_URL']}/repos/{env['GITHUB_REPOSITORY']}/actions/runs/"
            f"{env['GITHUB_RUN_ID']}/attempts/{env['GITHUB_RUN_ATTEMPT']}")
    for retry in range(2):
        try:
            run = api(base)
            result = api(base + '/jobs?per_page=100')
            if result['total_count'] > len(result['jobs']):
                raise ValueError('Incomplete response')
            jobs = [job for job in result['jobs'] if job['name'] != env['GITHUB_JOB']]
            if not jobs or any(job['status'] != 'completed' for job in jobs):
                raise ValueError('Job results are not ready')
            return summary(run, jobs)
        except (OSError, KeyError, ValueError, TypeError):
            if not retry:
                time.sleep(1)
    return '本次运行的耗时数据暂不可用，请查看 Actions 各任务的执行记录。\n'


if __name__ == '__main__':
    result = report()
    print(result)
    with Path(os.environ['GITHUB_STEP_SUMMARY']).open('a') as out:
        out.write(result)
