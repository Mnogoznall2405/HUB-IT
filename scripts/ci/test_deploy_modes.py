"""Isolated deployment-mode checks for deploy.ps1 and the release applier.

Every invocation target is a temporary-directory stand-in that only records a
trace line; no real service, PM2, IIS or network resource is ever contacted.
"""
import shutil
import subprocess as sp
import tempfile
import unittest
from pathlib import Path

src = Path(__file__).resolve().parents[1]


@unittest.skipUnless(shutil.which('pwsh'), 'PowerShell 7 required')
class DeploymentModes(unittest.TestCase):
    def test_isolated_deploy_modes(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            (d / 'pm2').mkdir()
            (d / 'iis').mkdir()
            shutil.copyfile(src / 'deploy.ps1', d / 'deploy.ps1')
            shutil.copyfile(src / 'releases/Deploy-HubItRelease.ps1', d / 'archive.ps1')
            for f in ['iis/publish_frontend_iis', 'pm2/restart-all', 'pm2/restart-backend',
                      'pm2/restart-chat-scale', 'pm2/health-check']:
                (d / (f + '.ps1')).write_text(
                    "Add-Content -LiteralPath trace -Value ('" + f + " ' + ($args -join ' '))\n",
                    encoding='utf-8')

            def check(args, want, fail='', dual=True, script='deploy.ps1'):
                (d / 'pm2/chat-runtime-mode.ps1').write_text(
                    "function Get-ChatRuntimeMode { param($ProjectRoot) return '"
                    + ('dual' if dual else 'single') + "' }",
                    encoding='utf-8')
                (d / 'trace').write_text('', encoding='utf-8')
                p = sp.run(
                    ['pwsh', '-NoProfile', '-File', str(d / script), *args.split()],
                    cwd=d, capture_output=True, text=True, encoding='utf-8', errors='replace')
                trace = (d / 'trace').read_text(encoding='utf-8')
                self.assertEqual(bool(p.returncode), bool(fail), (args, p.stderr))
                if fail:
                    self.assertIn(fail, p.stderr, (args, p.stderr))
                got = [line.split()[0].split('/')[-1] for line in trace.splitlines()]
                self.assertEqual(got, want, (args, trace))
                return trace, p.stdout

            pub, be, health, roll, full = (
                'publish_frontend_iis restart-backend health-check'
                ' restart-chat-scale restart-all'.split())
            tr, _ = check(
                '-ExpectedSha test -EnvFile local -Mirror -FreshInstall', [pub, be, health])
            for token in ['SkipScanRestart', 'ExpectedSha', 'EnvFile', 'Mirror', 'FreshInstall']:
                self.assertIn(token, tr)
            self.assertNotIn(
                'SkipScanRestart', check('-LightRestart -BackendOnly', [be, health])[0])
            check('-FrontendOnly -SkipHealthCheck', [pub])
            self.assertIn(
                'SkipSharedWorkers', check('-RollingChat', [pub, be, roll, health])[0])
            check('-RollingChat -ChatMode dual', [], 'requires dual', False)
            check('-FullRestart -ChatMode single', [pub, full, health])
            check('-RollingChat -FullRestart', [], 'Choose only')
            check('-RollingChat -FrontendOnly', [], 'cannot be combined')
            self.assertIn('restart-chat-scale', check('-DryRun -RollingChat', [])[1])
            for env in ['Production', 'Development']:
                check(
                    '-Apply -ReleaseEnvironment ' + env + ' -ReleaseArchivePath missing.zip',
                    [], 'AllowChatDowntime', script='archive.ps1')


if __name__ == '__main__':
    unittest.main()
