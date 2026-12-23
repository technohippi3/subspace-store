#!/usr/bin/env python3
"""Render reference files for offline review of the pinned O141 fixture."""
import copy
import json
from pathlib import Path
import sys

repository = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(repository / "deploy/native"))
from profile import PROFILE, generate  # noqa: E402


def base(network):
    return {'profile': PROFILE, 'installation': 'fixture', 'network': network, 'publicOrigin': 'https://store.fixture.test',
      'tlsCAFile': '/etc/subspace-store/ca.pem',
      'core': {'url': 'http://127.0.0.1:18443', 'cookiePath': '/native/core.cookie', 'wallet': 'store',
        'genesis': '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206', 'descriptorHash': 'a' * 64},
      'spaced': {'url': 'http://127.0.0.1:7224', 'cookiePath': '/native/spaced.cookie', 'operatorWallet': 'operator', 'space': 'space'},
      'proverUrl': 'http://127.0.0.1:18111', 'relayUrl': 'http://127.0.0.1:18112',
      'ports': {'buyer': 18951, 'operator': 18952, 'registry': 18949, 'subs': 7777, 'https': 443},
      'limits': {'windowSeconds': 3600, 'maximumRequests': 120, 'maximumOrders': 10000},
      'minimumFeeRateSatVb': 2, 'maximumFeeRateSatVb': 20, 'riskBudgetSats': 100000,
      'refundPolicy': {'minimumRate': 1000, 'maximumRate': 100000, 'fallbackRate': 2000, 'buyerFeeCeiling': 300,
        'confirmationTarget': 6, 'maximumFee': 10000, 'maximumRefund': 100000},
      'merchantDestinations': [], 'recovery': {'host': 'recovery.fixture.test', 'port': 22, 'user': 'recovery',
        'knownHostsFile': '/etc/subspace-store/recovery-known-hosts'},
      'secrets': {'endpoint': 'https://app.infisical.com', 'projectId': 'fixture-project', 'environment': 'fixture',
        'path': '/installation', 'caFile': '/etc/ssl/certs/ca-certificates.crt'}, 'certificateTTLSeconds': 3600}


def write(path, value):
    path.write_text(json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n')
    path.chmod(0o600)


def main():
    if len(sys.argv) != 2:
        raise SystemExit(2)
    artifact = Path(sys.argv[1])
    artifact.mkdir(parents=True, exist_ok=False)
    for network in ('regtest', 'mainnet'):
        value = base(network)
        write(artifact / f'input-{network}.json', value)
        generate(artifact / f'input-{network}.json', artifact / f'python-{network}')
    unicode_value = base('regtest')
    unicode_value['secrets']['path'] = '/installation/é😀'
    write(artifact / 'input-unicode.json', unicode_value)
    generate(artifact / 'input-unicode.json', artifact / 'python-unicode')
    big_integer = base('regtest')
    big_integer['limits']['maximumRequests'] = 9007199254740993
    write(artifact / 'input-big-integer.json', big_integer)
    generate(artifact / 'input-big-integer.json', artifact / 'python-big-integer')
    control_escape = base('regtest')
    control_escape['secrets']['path'] = '/installation/\x7f'
    write(artifact / 'input-control-escape.json', control_escape)
    generate(artifact / 'input-control-escape.json', artifact / 'python-control-escape')
    mutations = {}
    def changed(name, update):
        value = base('regtest')
        update(value)
        write(artifact / f'mutation-{name}.json', value)
        try:
            generate(artifact / f'mutation-{name}.json', artifact / f'python-mutation-{name}')
        except Exception:
            mutations[name] = False
        else:
            mutations[name] = True
    changed('capacity', lambda p: p['limits'].__setitem__('maximumOrders', 10001))
    changed('recovery-password', lambda p: p['recovery'].__setitem__('password', 'fixture-inline-value'))
    changed('recovery-private-key', lambda p: p['recovery'].__setitem__('privateKey', 'fixture-inline-value'))
    changed('recovery-host-inline', lambda p: p['recovery'].__setitem__('host', 'user:fixture-inline-value@host'))
    changed('recovery-user-option', lambda p: p['recovery'].__setitem__('user', '-option'))
    changed('recovery-port-bool', lambda p: p['recovery'].__setitem__('port', True))
    changed('recovery-known-hosts-relative', lambda p: p['recovery'].__setitem__('knownHostsFile', 'relative'))
    changed('ports-duplicate', lambda p: p['ports'].__setitem__('subs', 443))
    changed('ports-bool', lambda p: p['ports'].__setitem__('subs', True))
    changed('ports-float', lambda p: p['ports'].__setitem__('https', 443.0))
    changed('wallet-type', lambda p: p['core'].__setitem__('wallet', 123))
    changed('space-type', lambda p: p['spaced'].__setitem__('space', 0))
    changed('public-port-mismatch', lambda p: p.__setitem__('publicOrigin', 'https://store.fixture.test:444'))
    changed('public-double-slash', lambda p: p.__setitem__('publicOrigin', 'https://store.fixture.test//'))
    (artifact / 'manifest.json').write_text(json.dumps({'version': 1, 'mutations': mutations}, sort_keys=True) + '\n')


if __name__ == '__main__':
    main()
