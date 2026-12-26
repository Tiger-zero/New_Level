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
        self.assertIn('9 分 48 秒', result)
        self.assertIn('| +134s | 362s | `deploy` (126s)', result)

    def test_overlapping_failures_and_skips(self):
        jobs = [job('first', '03:01', '03:30'), job('second', '03:05', '03:20'),
                job('third', '03:10', '03:25', 'failure'), job('publish', '04:00', '04:10', 'skipped')]
        result = summary(dict(run_attempt=1, created_at=at('03:00')), jobs)
        self.assertIn('0 分 30 秒', result)
        self.assertIn('20 秒', result)
        self.assertIn('0 分 59 秒', result)
        self.assertNotIn('发布完成', result)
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


@patch.dict(os.environ, GITHUB_JOB='report')
class HistoryTest(unittest.TestCase):
    def setUp(self):
        self.run_info = dict(run_number=29, workflow_id=7, run_attempt=1, event='push', head_branch='main',
                             created_at=at('03:00'))
        self.jobs = [job('test', '03:03', '03:17'), job('publish', '03:20', '03:30')]
        self.jobs[0]['steps'] = [job('Run deployment checks (ui)', '03:07', '03:12')]
        self.previous = dict(id=42, run_number=28, run_attempt=1, created_at=at('02:00'))

    @patch('scripts.ci_summary.api')
    def test_only_previous_successful_push_with_publish(self, api):
        # Skip a newer run and a successful docs push. Exclude report on both sides.
        history = [dict(run_number=30), dict(id=44, run_number=28, run_attempt=1), dict(self.previous, run_number=25)]
        docs = [job('publish', '02:02', '02:04', 'skipped')]
        prior = [job('test', '02:04', '02:11'), job('publish', '02:12', '02:22'), job('report', '02:23', '02:35')]
        prior[0]['steps'] = [job('Run deployment checks (full)', '02:08', '02:10')]
        def fetch(url):
            if '/workflows/' in url:
                return dict(workflow_runs=history)
            jobs = docs if '/runs/44/' in url else prior
            return dict(total_count=len(jobs), jobs=jobs)

        api.side_effect = fetch
        result = summary(self.run_info, self.jobs, 'base')
        self.assertIn('/workflows/7/runs?branch=main&event=push&status=success', api.call_args_list[0].args[0])
        api.assert_any_call('base/runs/42/attempts/1/jobs?per_page=100')
        self.assertIn('#25 对比（full → ui）', result)
        self.assertIn('实际用时变化 **+8 秒**', result)
        self.assertIn('累计运行器用时变化 **+7 秒**', result)
        self.assertNotIn('同级', result)

    @staticmethod
    def history(entries):
        def fetch(url):
            if '/workflows/' in url:
                return dict(workflow_runs=[dict(id=n, run_number=n, run_attempt=1, created_at=at('02:00'))
                                           for n in entries])
            number = int(url.split('/runs/')[1].split('/')[0])
            if entries[number] is None:
                raise TimeoutError()
            step, end = entries[number]
            jobs = [job('verify', '02:04', '02:15'), job('publish', '02:12', end), job('report', end, '02:59')]
            jobs[0]['steps'] = [job('Run deployment checks ' + step, '02:04', '02:15')]
            return dict(total_count=len(jobs), jobs=jobs)
        return fetch

    @patch('scripts.ci_summary.api')
    def test_medians_use_newest_three_matches_and_bound_requests(self, api):
        api.side_effect = self.history({
            25: ('(ui)', '02:35'), 26: ('(ui)', '02:55'), 27: ('(ui) [cli/0]', '02:19'),
            28: ('(editor) [cli/0]', '02:24'), 24: ('(ui)', '02:54'), 23: ('(ui)', '02:38')})
        result = summary(self.run_info, self.jobs, 'base')
        self.assertIn('上次 main 发布 #28 对比（editor → ui）', result)
        self.assertIn('同级 ui 历史样本（#27、#26、#25）', result)
        self.assertIn('实际用时中位数为 **35 秒**（本次 -5 秒）', result)
        self.assertIn('累计运行器用时中位数为 **34 秒**（本次 -10 秒）', result)
        self.assertEqual(api.call_count, 6)
        self.assertNotIn('/runs/23/', str(api.call_args_list))

    @patch('scripts.ci_summary.api')
    def test_excludes_other_backup_policies_and_marks_unknown_ones(self, api):
        self.jobs[0]['steps'][0]['name'] = 'Run deployment checks (full) [timer/0]'
        api.side_effect = self.history({
            28: ('(full) [cli/0]', '02:56'), 27: ('(full) [timer/1]', '02:54'),
            26: ('(full) [timer/0]', '02:22'), 25: ('(full)', '02:25'), 24: ('(ui)', '02:55')})
        result = summary(self.run_info, self.jobs, 'base')
        self.assertIn('上次 main 发布 #28', result)
        self.assertIn('同级 full 历史样本（#26、#25）', result)
        self.assertIn('中位数为 **23.5 秒**', result)
        self.assertIn('部分记录未标注备份策略', result)

    @patch('scripts.ci_summary.api')
    def test_history_failure_keeps_other_samples_and_current_stats(self, api):
        api.side_effect = self.history({28: None, 27: ('(ui)', '02:24')})
        result = summary(self.run_info, self.jobs, 'base')
        self.assertIn('无法获取历史', result)
        self.assertNotIn('上次 main 发布 #27', result)
        self.assertIn('同级 ui 历史样本（#27）', result)
        self.assertIn('0 分 30 秒', result)
        self.assertIn('0 分 24 秒', result)
        api.side_effect = self.history({28: ('(ui)', '02:24'), 27: None})
        self.assertIn('上次 main 发布 #28', summary(self.run_info, self.jobs, 'base'))

    @patch('scripts.ci_summary.api')
    def test_no_comparison_for_test_only_failures_or_retries(self, api):
        for event in ('pull_request', 'workflow_dispatch', 'schedule'):
            summary({**self.run_info, 'event': event}, self.jobs, 'base')
        summary({**self.run_info, 'run_attempt': 2, 'run_started_at': at('03:00')}, self.jobs, 'base')
        for status in ('failure', 'skipped'):
            self.jobs[1]['conclusion'] = status
            summary(self.run_info, self.jobs, 'base')
        api.assert_not_called()

    @patch('scripts.ci_summary.api')
    def test_missing_or_incomplete_history_preserves_current_metrics(self, api):
        for responses, note in [
                ([OSError()], '无法获取历史'),
                ([dict(workflow_runs=[])], '没有可比较的发布'),
                ([dict(workflow_runs=[dict(self.previous, run_attempt=2)])], '包含重试'),
                ([dict(workflow_runs=[self.previous]), dict(total_count=2, jobs=[])], '无法获取历史')]:
            api.side_effect = responses
            result = summary(self.run_info, self.jobs, 'base')
            self.assertIn(note, result)
            self.assertIn('0 分 30 秒', result)
            self.assertIn('0 分 24 秒', result)
