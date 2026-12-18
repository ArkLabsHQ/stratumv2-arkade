"""Launch pinned upstream SRI and a disposable, loopback-only regtest stack."""
import json
import secrets
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.request import urlopen

from pool import ROOT, check
from stack import create, settings

APP_REV = '499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45'
IMAGE = 'ark-sri-lab:' + APP_REV[:8]
FAULT = 'ark-sri-drop:' + APP_REV[:8]
CORE = 'ark-sri-core:31.0'
FILES = ROOT / 'sri-lab'
AUTHORITY = '9auqWEzQDVyd2oe1JVGFLMLHZtCo2FFqZwtKA5gd9xbuEu7PH72'


def capture(*cmd):
    return subprocess.check_output(cmd,text=True,timeout=60).strip()


def build(direct=False):
    (ROOT/'run').mkdir(exist_ok=True)
    for image,name in [(CORE,'core'),(FAULT,'ignore') if direct else (IMAGE,'sri')]:
        if subprocess.run(['docker','image','inspect',image],stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL).returncode == 0:
            continue
        ctx = FILES
        if name in ('sri','ignore'):
            ctx = Path(tempfile.mkdtemp(prefix='sri-src-',dir=ROOT/'run'))
            subprocess.run(['git','init','-q',str(ctx)],check=True)
            subprocess.run(['git','-C',str(ctx),'fetch','--depth=1',
                            'https://github.com/stratum-mining/sv2-apps.git',APP_REV],check=True)
            subprocess.run(['git','-C',str(ctx),'checkout','--detach','FETCH_HEAD'],check=True)
            check(capture('git','-C',str(ctx),'rev-parse','HEAD')==APP_REV,'wrong SRI revision')
        options=['--build-context','fault='+str(FILES)] if name=='ignore' else []
        subprocess.run(['docker','build','--platform','linux/amd64',*options,'-f',str(FILES/('Dockerfile.'+name)),
                        '-t',image,str(ctx)],check=True)


def create_project(direct=False):
    folder = create()
    path = folder / 'docker' / 'compose.base.yml'
    source = path.read_text(encoding='utf8')
    base = 'image: ${BITCOIN_IMAGE:-btcpayserver/bitcoin:31.0}'
    check(base in source and '        txindex=1' in source,'unexpected compose layout')
    source = source.replace(base, 'image: '+CORE,1).replace('        txindex=1',
                    '        txindex=1\n        ipcbind=unix',1)
    if direct:
        with (folder/'lab.env').open('a') as f:
            f.write('ARKD_VTXO_TREE_EXPIRY=480\n')
        # Use a private subnet for this project even if other labs occupy Docker's defaults.
        cidr=f'10.{192+secrets.randbelow(32)}.{secrets.randbelow(256)}.0/24'
        source+='\nnetworks:\n  default:\n    ipam:\n      config:\n        - subnet: '+cidr+'\n'
    path.write_text(source, encoding='utf8')
    return folder


# The published SRI signet examples supply these disposable Noise fixture keys.
KEY = '2Zdzjqd9c7EB4C9FBuqyDNzErruL4DNrJHoL5jhdE6QVArUTR8'
CERT = '11HpWbvGUzBwSTTVZMX6Dc1bVAupxFfvzkFqWfcQzXwVWWeCFQ6rQTDtrNbv4ncSx11gBb1trRbuhuCuXNptqbQBHnyx4VJKULV9e4AWew'


def pool_config(script):
    return f"""static_private_key = "{KEY}"
certificate = "{CERT}"
authority_public_key = "{AUTHORITY}"
listen_address = "0.0.0.0:33333"
coinbase_reward_script = "raw({script})"
server_id = 1
pool_signature = "SRI Arkade Regtest"
shares_per_minute = 6.0
share_batch_size = 1
monitoring_address = "0.0.0.0:9090"
monitoring_cache_refresh_secs = 1
[template_provider_type.BitcoinCoreIpc]
network = "regtest"
data_dir = "/data"
fee_threshold = 100
min_interval = 1
"""


def translator_config(host,identity):
    return f"""downstream_address = "0.0.0.0"
downstream_port = 34255
max_supported_version = 2
min_supported_version = 2
downstream_extranonce2_size = 16
verify_payout = true
aggregate_channels = false
supported_extensions = []
[downstream_difficulty_config]
min_individual_miner_hashrate = 0.01
shares_per_minute = 6.0
enable_vardiff = false
job_keepalive_interval_secs = 0
[[upstreams]]
address = "{host}"
port = 33333
authority_pubkey = "{AUTHORITY}"
user_identity = "{identity}"
"""


class Reference:
    def __init__(self,project,work):
        settings(project)
        self.project,self.work=project.name,work
        self.prefix=self.project+'-'+work.name
        self.containers={}
        self.ignore=None
        self.pool=self.prefix+'-pool'

    def launch(self,label,config,ports):
        name=self.prefix+'-'+label
        path=self.work/(label+'.toml')
        path.write_text(config,encoding='utf8')
        is_pool = label=='pool'
        args=['docker','run','--detach','--name',name,'--network',self.project+'_default',
              '-v',f'{path}:/etc/sri.toml:ro','-e','RUST_LOG=info','-e','TOKIO_WORKER_THREADS=2']
        if is_pool:
            args.extend(['-v',self.project+'_bitcoin_datadir:/data:ro'])
            if self.ignore:
                args.extend(['-e','SRI_IGNORE_EXTRANONCE='+self.ignore])
        for port in ports:
            args.extend(['-p',f'127.0.0.1::{port}'])
        binary='pool_sv2' if is_pool else 'translator_sv2'
        cid=capture(*args,FAULT if self.ignore else IMAGE,binary,'-c','/etc/sri.toml')
        self.containers[label]=cid
        for _ in range(30):
            data=json.loads(capture('docker','inspect',cid))[0]
            if not data['State']['Running']:
                raise RuntimeError(self.logs(label)[-1400:])
            bindings=data['NetworkSettings']['Ports']
            if all(bindings.get(f'{p}/tcp') for p in ports):
                return [int(bindings[f'{p}/tcp'][0]['HostPort']) for p in ports]
            time.sleep(.2)
        raise TimeoutError('no published SRI ports')

    def logs(self,label):
        return subprocess.check_output(['docker','logs',self.containers[label]],
                        text=True,encoding='utf8',errors='replace',stderr=subprocess.STDOUT)

    def start_pool(self,script):
        self.port,self.api=self.launch('pool',pool_config(script),[33333,9090])
        for _ in range(60):
            try:
                self.query('/clients')
                return
            except OSError:
                time.sleep(.3)
        raise RuntimeError('SRI monitoring not ready: '+self.logs('pool')[-1300:])

    def query(self,suffix):
        with urlopen(f'http://127.0.0.1:{self.api}/api/v1'+suffix,timeout=3) as reply:
            return json.loads(reply.read())

    def channels(self):
        channels=[]
        for client in self.query('/clients')['items']:
            cid=client['client_id']
            try:
                data=self.query(f'/clients/{cid}/channels')
            except OSError:
                continue
            channels.extend(dict(row,client_id=cid) for row in data['extended_channels'])
        return channels

    def start_translator(self,label,identity):
        port,=self.launch(label,translator_config(self.pool,identity),[34255])
        return port

    def stop(self,labels=None):
        labels=list(self.containers) if labels is None else list(labels)
        if not labels:
            return
        cids=[self.containers[l] for l in labels]
        try:
            for label in labels:
                (self.work/(label+'.log')).write_text(self.logs(label),encoding='utf8')
        finally:
            subprocess.run(['docker','rm','-f',*cids],check=True,stdout=subprocess.DEVNULL)
            for label in labels:
                del self.containers[label]
