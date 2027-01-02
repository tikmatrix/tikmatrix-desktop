import hashlib
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import Mock, patch
import zipfile

seal = runpy.run_path(str(Path(__file__).with_name('sign-runtime.py')))['seal']


class RuntimeTests(unittest.TestCase):
    def test_timestamp_retry_still_requires_verification(self):
        sign = runpy.run_path(str(Path(__file__).with_name('sign-runtime.py')))['sign']
        failed = Mock(returncode=1, stderr='A timestamp was expected but was not found.')
        with patch('time.sleep'), patch('subprocess.run', side_effect=[failed, Mock(returncode=0), Mock()]) as run:
            sign('test', 'chain', 'identity')
            self.assertEqual(run.call_count, 3)
            for call in run.call_args_list[:2]:
                self.assertIn('--timestamp', call.args[0])
            self.assertIn('--verify', run.call_args.args[0])
        with patch('time.sleep'), patch('subprocess.run', return_value=failed):
            with self.assertRaises(RuntimeError):
                sign('test', 'chain', 'identity')

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.zip = Path(tmp.name) / 'python-test.zip'
        with zipfile.ZipFile(self.zip, 'w', zipfile.ZIP_DEFLATED) as z:
            for name in ('bin/python3.13', 'lib/a.so', 'lib/b.dylib', 'lib/a.py'):
                z.writestr(name, b'data')
        self.manifest = self.zip.with_suffix('.zip.sha256')
        self.manifest.write_text(self.digest())

    def digest(self):
        return hashlib.sha256(self.zip.read_bytes()).hexdigest()

    def test_signs_code_and_refreshes_manifest(self):
        seal(self.zip, lambda p: p.write_bytes(b'signed'))
        self.assertEqual(self.manifest.read_text().strip(), self.digest())
        with zipfile.ZipFile(self.zip) as z:
            self.assertEqual(len(z.infolist()), 4)
            for name in z.namelist():
                self.assertEqual(z.read(name), b'data' if name.endswith('.py') else b'signed')

    def test_bad_digest_and_signing_error_abort(self):
        before = self.digest()
        with self.assertRaises(RuntimeError):
            seal(self.zip, lambda p: self.fail_sign())
        self.assertEqual(self.digest(), before)
        self.assertEqual(self.manifest.read_text(), before)
        self.manifest.write_text('invalid')
        with self.assertRaises(ValueError):
            seal(self.zip, lambda p: self.fail('should not sign'))

    def fail_sign(self):
        raise RuntimeError('signing failed')


if __name__ == '__main__':
    unittest.main()
