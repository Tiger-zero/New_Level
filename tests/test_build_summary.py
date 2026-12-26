"""Only BuildKit progress metadata may appear in the job summary."""
from contextlib import redirect_stdout
from io import StringIO
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from scripts.build_summary import report, summary


class BuildSummaryTest(unittest.TestCase):
    def test_resumed_vertex_preserves_hits_and_reports_final_duration_once(self):
        blob = 'sha256:' + 'a' * 64
        lines = [
            '#16 importing cache manifest from gha:secret',
            '#16 DONE 0.6s',
            '#19 [web 4/5] RUN --mount=type=cache,target=/root/.npm npm ci',
            '#19 CACHED',
            '#20 [web 5/5] RUN npm run build',
            f'#20 {blob} 274.75MB / 274.75MB 48.4s done',
            '#20 DONE 48.6s',
            '#20 [web 5/5] RUN npm run build',
            f'#20 extracting {blob} 2.1s done',
            '#20 DONE 50.8s',
            '#21 [backend 4/4] RUN CGO_ENABLED=0 go build .',
            '#21 DONE 14.5s',
            '#26 [stage-5 5/5] RUN secret',
            '#26 CACHED',
            '#27 exporting to oci image format',
            '#26 [stage-5 5/5] RUN secret',
            f'#26 {blob} 12.61MB / 12.61MB 2.6s done',
            f'#26 {blob} 104.53kB / 104.53kB 0.4s done',
            '#26 DONE 2.7s',
            '#27 DONE 2.8s',
        ]
        result = summary(lines, 'amd64')
        self.assertIn('4 个可缓存步骤中，2 个', result)
        self.assertIn('缓存索引导入 | — | 0.6s', result)
        self.assertIn('安装依赖 | 命中', result)
        self.assertIn('前端 · 构建 | — | 50.8s | 274.75 MB | 48.4s', result)
        self.assertEqual(1, result.count('#20 '))
        self.assertIn('Go · 编译 | — | 14.5s', result)
        self.assertIn('命中 | 2.7s | 12.61 MB | 2.6s', result)
        self.assertIn('OCI 导出 | — | 2.8s', result)
        self.assertNotIn('secret', result)

    def test_export_interleaving_and_untrusted_output(self):
        result = summary([
            '#1 [linux/arm64 webdist 1/1] COPY --from=web /build/dist/ /dist/',
            '#1 CACHED',
            '#2 exporting to GitHub Actions Cache',
            '#2 preparing build cache for export 16.5s done',
            '#2 sending cache export 80.4s done',
            '#3 [secret 1/2] FROM secret',
            '#3 ERROR: secret',
            '#2 DONE 96.9s',
            '#3 1.0 ::warning::secret',
        ], 'arm64')
        self.assertIn('arm64', result)
        self.assertIn('前端成品 · COPY | 命中', result)
        self.assertIn('缓存导出 | — | 96.9s', result)
        self.assertIn('未完成', result)
        self.assertNotIn('secret', result)
        self.assertNotIn('16.5s', result)
        self.assertNotIn('80.4s', result)

    def test_report_appends_and_tolerates_bad_input_or_missing_files(self):
        with tempfile.TemporaryDirectory() as folder, redirect_stdout(StringIO()) as stream:
            log = Path(folder) / 'build.log'
            out = Path(folder) / 'report'
            out.write_text('prior\n')
            with patch.dict(os.environ, GITHUB_STEP_SUMMARY=str(out)):
                report(log, 'amd64')
                log.write_bytes(b'\xffsecret\n')
                report(log, 'amd64')
                log.write_text('#1 [web 1/2] RUN secret\n#1 DONE 2.0s\n')
                report(log, 'secret')
                report(log, 'arm64')
            with patch.dict(os.environ, GITHUB_STEP_SUMMARY=folder):
                report(log, 'amd64')
            self.assertTrue(out.read_text().startswith('prior\n未找到'))
            self.assertIn('2.0s', out.read_text())
            self.assertNotIn('secret', stream.getvalue() + out.read_text())
