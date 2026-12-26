"""Report this attempt and compare successful main pushes. Never gate publication."""
from dataclasses import dataclass
from datetime import datetime
import json
import os
from pathlib import Path
import re
import time
from urllib.request import Request, urlopen


API_ERRORS = (OSError, KeyError, ValueError, TypeError)


def api(url):
    request = Request(url, headers={'Authorization': 'Bearer ' + os.environ['GITHUB_TOKEN']})
    with urlopen(request, timeout=3) as response:
        return json.load(response)


def timestamp(value):
    return int(datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp())


def label(name):
    return '`' + ' '.join(name.split()).replace('`', '′').replace('|', '｜') + '`'


def duration(seconds):
    return f'{seconds // 60} 分 {seconds % 60} 秒'


@dataclass(frozen=True)
class Totals:
    elapsed: int
    runner: int
    overlap: int


def attempt_start(run):
    # created_at on a rerun still belongs to the original attempt.
    return timestamp(run['created_at'] if run['run_attempt'] == 1 else run['run_started_at'])


def totals(run, jobs):
    origin = attempt_start(run)
    events = []
    for job in jobs:
        if job.get('conclusion') != 'skipped' and job.get('started_at') and job.get('completed_at'):
            events.extend([(timestamp(job['started_at']), 1), (timestamp(job['completed_at']), -1)])

    # Three simultaneous jobs cost three runner seconds per second of wall time.
    active = overlap = runner = 0
    last = origin
    for at, delta in sorted(events):
        runner += active * (at - last)
        if active >= 2:
            overlap += at - last
        active += delta
        last = at
    return Totals(last - origin, runner, overlap)


def attempt_jobs(base):
    result = api(base + '/jobs?per_page=100')
    if result['total_count'] > len(result['jobs']):
        raise ValueError('Incomplete response')
    jobs = [job for job in result['jobs'] if job['name'] != os.environ['GITHUB_JOB']]
    if not jobs or any(job['status'] != 'completed' for job in jobs):
        raise ValueError('Job results are not ready')
    return jobs


def released(jobs):
    return any(j['name'] == 'publish' and j.get('conclusion') == 'success' for j in jobs)


def tier(jobs):
    for job in jobs:
        for step in job.get('steps', []):
            match = re.fullmatch(r'Run deployment checks \((full|editor|ui)\)', step['name'])
            if match and step.get('conclusion') == 'success':
                return match[1]
    return '未知'


def comparison(base, run, jobs, current):
    if (run['run_attempt'] != 1 or run.get('event') != 'push'
            or run.get('head_branch') != 'main' or not released(jobs)):
        return ''
    try:
        # Bound requests even after many consecutive documentation pushes.
        workflow = f"{base}/workflows/{run['workflow_id']}"
        history = api(workflow + '/runs?branch=main&event=push&status=success&per_page=4')
        older = [r for r in history['workflow_runs'] if r['run_number'] < run['run_number']]
        for previous in older[:3]:
            if previous['run_attempt'] != 1:
                # A partial retry does not measure the complete release.
                return '上次成功运行包含重试，暂不比较耗时。'
            past = attempt_jobs(f"{base}/runs/{previous['id']}/attempts/1")
            if not released(past):
                continue
            prior = totals(previous, past)
            return (f"与上次 main 发布 #{previous['run_number']} 对比（{tier(past)} → {tier(jobs)}），"
                    f"实际用时变化 **{current.elapsed - prior.elapsed:+d} 秒**，"
                    f"累计运行器用时变化 **{current.runner - prior.runner:+d} 秒**。")
    except API_ERRORS:
        return '暂时无法获取历史运行数据。'
    return '最近的成功推送中没有可比较的发布记录。'


def summary(run, jobs, base=None):
    attempt = run['run_attempt']
    origin = attempt_start(run)
    current = totals(run, jobs)
    rows = []
    for job in jobs:
        status = job.get('conclusion') or job['status']
        offset = elapsed = slow = '—'
        if status != 'skipped' and job.get('started_at') and job.get('completed_at'):
            start, end = timestamp(job['started_at']), timestamp(job['completed_at'])
            offset, elapsed = f'+{start - origin}s', f'{end - start}s'
            steps = [(timestamp(s['completed_at']) - timestamp(s['started_at']), s['name'])
                     for s in job.get('steps', []) if s.get('started_at') and s.get('completed_at')
                     and s.get('conclusion') != 'skipped']
            if steps:
                seconds, name = max(steps)
                slow = f'{label(name)} ({seconds}s)'
        rows.append(f"| {label(job['name'])} | {status} | {offset} | {elapsed} | {slow} |")

    cutoff = '发布完成' if released(jobs) else '最后一项任务结束'
    return '\n'.join([
        f'## 第 {attempt} 次尝试 · 耗时统计',
        f'从本次尝试开始到{cutoff}共 **{duration(current.elapsed)}**，'
        f'累计运行器用时 **{duration(current.runner)}**，其中至少两个任务同时运行 **{current.overlap} 秒**。',
        '实际用时含排队等待，累计用时将并行任务分别计入。两项均排除报告任务自身和跳过的任务。',
        comparison(base, run, jobs, current) if base else '', '',
        '| 任务 | 结果 | 启动时间 | 用时 | 最慢步骤 |',
        '|---|---|---:|---:|---|', *rows, '',
    ])


def report():
    env = os.environ
    base = f"{env['GITHUB_API_URL']}/repos/{env['GITHUB_REPOSITORY']}/actions"
    attempt = f"{base}/runs/{env['GITHUB_RUN_ID']}/attempts/{env['GITHUB_RUN_ATTEMPT']}"
    for retry in range(2):
        try:
            return summary(api(attempt), attempt_jobs(attempt), base)
        except API_ERRORS:
            if not retry:
                time.sleep(1)
    return '本次运行的耗时数据暂不可用，请查看 Actions 各任务的执行记录。\n'


if __name__ == '__main__':
    result = report()
    print(result)
    with Path(os.environ['GITHUB_STEP_SUMMARY']).open('a') as out:
        out.write(result)
