"""Sign the nested CoreDevice runtimes before sealing the outer app."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import zipfile


def sign(path, chain, identity):
    cmd = ['/usr/bin/codesign', '--force', '--timestamp', '--keychain', chain,
           '--sign', identity, '--options', 'runtime', str(path)]
    for delay in (0, 5, 15, 30):
        time.sleep(delay)
        result = subprocess.run(cmd, stderr=subprocess.PIPE, text=True)
        if result.returncode == 0:
            subprocess.run(['/usr/bin/codesign', '--verify', '--strict', str(path)], check=True)
            return
        if not any(s in result.stderr.lower() for s in (
                'timestamp service', 'a timestamp was expected but was not found',
                'timed out', 'connection reset', 'network connection')):
            break
    raise RuntimeError(result.stderr)


def seal(archive, signer):
    manifest = archive.with_suffix('.zip.sha256')
    if archive.is_symlink() or manifest.is_symlink():
        raise ValueError('Unexpected runtime link')
    if hashlib.sha256(archive.read_bytes()).hexdigest() != manifest.read_text().strip():
        raise ValueError('Runtime digest mismatch')
    with tempfile.TemporaryDirectory(dir=archive.parent) as tmp:
        output = Path(tmp) / 'signed.zip'
        with zipfile.ZipFile(archive) as src:
            if len(src.namelist()) != len(set(src.namelist())):
                raise ValueError('Duplicate runtime entry')
            # The signer never executes packaged files or uses member names as local paths.
            files = {}
            for idx, name in enumerate(src.namelist()):
                if name.startswith('bin/python') or name.endswith(('.so', '.dylib')):
                    f = Path(tmp) / str(idx)
                    f.write_bytes(src.read(name))
                    files[name] = f
            if not any(name.startswith('bin/python') for name in files):
                raise ValueError('Missing interpreter')
            with ThreadPoolExecutor(max_workers=4) as pool:
                list(pool.map(signer, files.values()))
            with zipfile.ZipFile(output, 'w') as dst:
                for entry in src.infolist():
                    name = entry.filename
                    data = files[name].read_bytes() if name in files else src.read(entry)
                    dst.writestr(entry, data)
        digest = hashlib.sha256(output.read_bytes()).hexdigest()
        output.replace(archive)
        manifest.write_text(digest + '\n')
        print(f'Signed {len(files)} runtime binaries in {archive.name}')


if __name__ == '__main__':
    folder, keychain, fingerprint = sys.argv[1:]
    for arch in ('aarch64', 'x86_64'):
        seal(Path(folder) / f'python-{arch}.zip', lambda p: sign(p, keychain, fingerprint))
