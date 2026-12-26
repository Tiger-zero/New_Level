"""Run timing and failure reporting must not change the release decision."""
import os
import unittest
from unittest.mock import patch

from scripts.ci_summary import report, summary


def at(time):
    return f'2026-12-26T01:{time}Z'


def job(name, start, end, result='success'):
    return dict(name=name, status='completed', conclusion=result, started_at=at(start), completed_at=at(end))


class SummaryTest(unittest.TestCase):
    def test_run_25(self):
        jobs = [job('plan', '03:12', '03:38'), job('test', '03:40', '05:20'),
                job('amd64', '05:23', '11:25'), job('arm64', '05:24', '06:28'),
                job('publish', '11:27', '12:03')]
        jobs[2]['steps'] = [job('deploy', '09:00', '11:06'), job('build', '06:00', '06:45')]
        result = summary(dict(run_attempt=1, created_at=at('03:09')), jobs)
        self.assertIn('8 分 54 秒', result)
        self.assertIn('64 秒', result)
        self.assertIn('| +134s | 362s | `deploy` (126s)', result)

    def test_overlapping_failures_and_skips(self):
        jobs = [job('first', '03:01', '03:30'), job('second', '03:05', '03:20'),
                job('third', '03:10', '03:25', 'failure'), job('publish', '04:00', '04:10', 'skipped')]
        result = summary(dict(run_attempt=1, created_at=at('03:00')), jobs)
        self.assertIn('0 分 30 秒', result)
        self.assertIn('20 秒', result)
        self.assertIn('`third` | failure', result)
        self.assertIn('`publish` | skipped | —', result)

    @patch.dict(os.environ, GITHUB_API_URL='https://api.github.com', GITHUB_REPOSITORY='Tiger-zero/Thinkflow',
                GITHUB_RUN_ID='123', GITHUB_RUN_ATTEMPT='2', GITHUB_JOB='report')
    @patch('scripts.ci_summary.time.sleep')
    @patch('scripts.ci_summary.api')
    def test_current_attempt_and_api_failure(self, api, sleep):
        run = dict(run_attempt=2, created_at=at('03:00'), run_started_at=at('15:00'))
        jobs = [job('test', '15:02', '15:22'), dict(name='report', status='in_progress')]
        api.side_effect = [TimeoutError(), run, dict(total_count=2, jobs=jobs)]
        result = report()
        self.assertIn('0 分 22 秒', result)
        self.assertNotIn('report', result)
        self.assertTrue(api.call_args.args[0].endswith('/runs/123/attempts/2/jobs?per_page=100'))
        sleep.assert_called_once()
        api.side_effect = OSError()
        self.assertIn('暂不可用', report())
