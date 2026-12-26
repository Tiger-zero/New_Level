"""Summarize one BuildKit --progress=plain stream without echoing command lines."""
from dataclasses import dataclass
import os
from pathlib import Path
import re
import sys


LINE = re.compile(r'(?:[0-9T:.-]+Z )?#([0-9]{1,5}) (.+)')
INSTRUCTION = re.compile(r'\[(?:linux/(?:amd64|arm64) )?([\w-]+) +[0-9]+/[0-9]+\] (FROM|WORKDIR|COPY|RUN) ')
NUMBER = r'[0-9]{1,8}(?:\.[0-9]{1,4})?'
DONE = re.compile(rf'DONE ({NUMBER})s')
DOWNLOAD = re.compile(rf'sha256:[a-f0-9]{{64}} {NUMBER}[kMGT]?B / ({NUMBER})([kMGT]?B) ({NUMBER})s done')
STAGES = {'web': '前端', 'webdist': '前端成品', 'backend': 'Go', 'pgtools': '数据库工具'}
EXPORTS = {'importing cache manifest': '缓存索引导入', 'exporting to GitHub Actions Cache': '缓存导出',
           'exporting to oci image format': 'OCI 导出', 'exporting to docker image format': '镜像导出'}


@dataclass
class Step:
    name: str
    cacheable: bool = False
    cached: bool = False
    failed: bool = False
    elapsed: float | None = None
    largest_mb: float = 0
    transfer: float = 0


def header(text):
    if match := INSTRUCTION.match(text):
        stage, command = match.groups()
        label = STAGES.get(stage, '运行镜像' if stage.startswith('stage-') else '其他阶段')
        for key, name in [('npm ci', '安装依赖'), ('npm run build', '构建'), ('go build', '编译')]:
            if command == 'RUN' and key in text:
                command = name
                break
        return Step(f'{label} · {command}', command != 'FROM')
    for prefix, name in EXPORTS.items():
        if text.startswith(prefix):
            return Step(name)


def parse(lines):
    steps = {}
    for line in lines:
        match = LINE.fullmatch(line.rstrip())
        if not match:
            continue
        number, text = match.groups()
        if step := header(text):
            # BuildKit can resume a vertex after reporting CACHED or DONE.
            steps.setdefault(number, step)
        elif number in steps:
            step = steps[number]
            if text == 'CACHED':
                step.cached = True
            elif text.startswith(('ERROR', 'CANCELED')):
                step.failed = True
            elif done := DONE.fullmatch(text):
                step.elapsed = float(done[1])
            elif layer := DOWNLOAD.fullmatch(text):
                size = float(layer[1]) * 1000 ** (['B', 'kB', 'MB', 'GB', 'TB'].index(layer[2]) - 2)
                if size > step.largest_mb:
                    step.largest_mb, step.transfer = size, float(layer[3])
    return steps


def summary(lines, arch):
    if arch not in ('amd64', 'arm64'):
        raise ValueError('Invalid architecture')
    steps = parse(lines)
    if not steps:
        return '未找到 BuildKit 步骤，详情请查看构建日志。\n'

    candidates = [s for s in steps.values() if s.cacheable]
    hits = sum(s.cached for s in candidates)
    rows = [f'### 应用镜像构建 · {arch}',
            f'排除 FROM 后，{len(candidates)} 个可缓存步骤中，{hits} 个明确标记为 CACHED。命中后仍可能下载镜像层。',
            '耗时包含层下载与解压，各步骤可能并行。仅展示每步有完整计时的最大层（至少 0.01 MB）。', '',
            '| 步骤 | 缓存标记 | 步骤耗时 | 最大下载层 | 该层下载耗时 |',
            '|---|---|---:|---:|---:|']
    for number, s in steps.items():
        cache = '命中' if s.cached else '—'
        elapsed = f'{s.elapsed:.1f}s' if s.elapsed is not None else '—'
        layer = f'{s.largest_mb:.2f} MB | {s.transfer:.1f}s' if s.largest_mb >= 0.01 else '— | —'
        status = '（未完成）' if s.failed else ''
        rows.append(f'| #{number} {s.name}{status} | {cache} | {elapsed} | {layer} |')
    return '\n'.join(rows) + '\n'


def report(path, arch):
    try:
        with Path(path).open(encoding='utf-8', errors='replace') as stream:
            result = summary(stream, arch)
        print(result)
        if output := os.getenv('GITHUB_STEP_SUMMARY'):
            with Path(output).open('a', encoding='utf-8') as out:
                out.write(result)
    except (OSError, ValueError):
        print('构建统计暂不可用，详情请查看构建日志。')


if __name__ == '__main__':
    report(*sys.argv[1:])
