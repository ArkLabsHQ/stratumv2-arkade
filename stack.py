"""Start a private, loopback-only Arkade regtest fixture from a pinned Git checkout."""
import os
import re
import socket
import subprocess
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REVISION = '9a48e981f5f55ce1c023e7904b359b648f5835ad'


def create():
    (ROOT / 'run').mkdir(exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix='sv2board-', dir=ROOT / 'run'))
    default = Path('C:/Git/arkade-regtest')
    repo = Path(os.environ.get('ARKADE_REGTEST', default))
    if not repo.is_dir():
        repo = folder / 'source'
        subprocess.run(['git', 'clone', '--no-checkout', 'https://github.com/ArkLabsHQ/arkade-regtest.git',
                        str(repo)], check=True)
    archive = folder / 'source.zip'
    subprocess.run(['git', '-C', str(repo), 'archive', '--format=zip', '-o', str(archive), REVISION],
                   check=True)
    with zipfile.ZipFile(archive) as z:
        z.extractall(folder)
    for service in ('base', 'ark'):
        path = folder / 'docker' / f'compose.{service}.yml'
        source = re.sub(r"(?m)^(\s*-\s*'?)((?:\$\{[A-Z0-9_]+_PORT:-).+:\d+'?)$",
                        r"\g<1>127.0.0.1:\2", path.read_text(encoding='utf8'))
        path.write_text(source, encoding='utf8')
    defaults = (folder / '.env.defaults').read_text(encoding='utf8')
    ports = set(re.findall(r'^([A-Z0-9_]+_PORT)=', defaults, re.M)) | {'MEMPOOL_MOCK_POOLS_PORT'}
    settings = {'REGTEST_PROJECT': folder.name, 'REGTEST_CONTAINER_PREFIX': folder.name + '-',
                'AUTOMINE_INTERVAL': '0', 'ARK_ONCHAIN_INPUT_FEE': '2000.0',
                'ARK_OFFCHAIN_OUTPUT_FEE': '0.0'}
    for service in ('arkd', 'arkd-signer', 'arkd-wallet'):
        settings[service.upper().replace('-', '_') + '_IMAGE'] = 'ghcr.io/arkade-os/' + service + ':v0.9.27'
    held = []
    for key in sorted(ports):
        s = socket.socket()
        s.bind(('127.0.0.1', 0))
        settings[key] = str(s.getsockname()[1])
        held.append(s)
    (folder / 'lab.env').write_text(''.join(f'{k}={v}\n' for k, v in settings.items()))
    for s in held:
        s.close()
    return folder


def settings(folder):
    folder = Path(folder).resolve()
    if folder.parent != ROOT / 'run' or not re.fullmatch(r'sv2board-[a-z0-9_]{8}', folder.name):
        raise ValueError('expected disposable stack directory')
    values = dict(line.split('=', 1) for line in (folder / 'lab.env').read_text().splitlines())
    if values['REGTEST_PROJECT'] != folder.name or values['REGTEST_CONTAINER_PREFIX'] != folder.name + '-':
        raise ValueError('wrong project')
    return values


def stack(folder, action):
    if action not in ('start', 'stop'):
        raise ValueError(action)
    env = {**os.environ, **settings(folder)}
    subprocess.run(['node', 'regtest.mjs', action, '--profile', 'ark', '--env', str(folder / 'lab.env')],
                   cwd=folder, env=env, check=True)


if __name__ == '__main__':
    path = create()
    print(path, flush=True)
    stack(path, 'start')
