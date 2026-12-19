"""Named spec coverage, separated by implementation and evidence type.

--check is the development gate. --release pilot additionally requires
TypeScript production tests of the release implementation. Python
controller/runner evidence remains migration comparison only, and a production
test file that invokes Python cannot supply pilot release evidence.
Discovery does not execute tests; CI must run the corresponding suites.
"""

import argparse
import ast
import json
import subprocess
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SPEC_FILES = ('PAYMENT-SPEC.md', 'PRIVATE-PURCHASE.md', 'PILOT-SPEC.md', 'STORAGE-SPEC.md',
              'CHECKOUT-SPEC.md', 'CORE-SPEC.md', 'REFUND-PREPARATION.md', 'REFUND-SENDING.md',
              'REFUND-FAMILIES.md', 'REFUND-OBLIGATIONS.md', 'REFUND-ESTIMATES.md',
              'EXCESS-DEADLINES.md', 'OPERATOR-INSPECTION.md', 'REGISTRY-ENTRY.md', 'CONTROLLER-PREPARATION.md', 'ENTRY-RECOVERY.md',
              'ENTRY-RELEASE.md', 'COMMITMENT-TRACKING.md', 'CERTIFICATES.md', 'FULFILLMENT.md', 'RUNTIME.md', 'ATTENDED-REFUNDS.md', 'SUPERSESSION.md', 'APPLICATION-RESTORE.md', 'RECONCILIATION.md', 'NETWORK-READINESS.md', 'NATIVE-EXPORT.md', 'RECOVERY-BACKEND.md', 'NATIVE-PACKAGE.md')
KINDS = ('python-model', 'python-store', 'python-controller', 'ts-model', 'ts-store')
CONTROLLER_FILES = {'test_controller_host.py', 'test_controller_lock.py',
                    'test_runner.py', 'test_runner_recovery.py',
                    'test_interrupted_broadcast.py', 'test_entry_recovery.py', 'test_entry_release.py',
                    'test_commitment_tracking.py', 'test_bound_certificates.py', 'test_bound_delivery.py', 'test_attended_refunds.py', 'test_supersession.py', 'test_bound_recovery.py', 'test_public_pilot.py'}
# These scenario drivers execute the Python controller across the TypeScript store.
CONTROLLER_TS_FILES = {'production/controller-cases.test.ts'}
CONTROLLER_SCENARIO_IMPORT = re.compile(
    r"""\bfrom\s*["']\./(?:controller-case-scenarios|issuance-deficit-scenarios|controller-case-fixture)\.mjs["']"""
)
SERVICE_PREFIXES = 'VHCASTY'
TS_LEXEMES = re.compile(r'//[^\n]*|/\*[\s\S]*?\*/|`(?:\\.|[^`\\])*`|'
                        r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'')
TS_CASE = re.compile(r'^\s*test(?P<method>\.(?:skip|todo|only))?\(\s*'
                     r'(?P<quote>["\'])(?P<id>[A-Z]\d+):[^\n]*?(?P=quote)\s*,', re.M)


def raw_typescript_case_ids(path):
    return sorted(set(re.findall(r'test\(["\']([A-Z]\d+):', path.read_text())))


def python_free_receipt(root, value, expected_revision):
    path = pathlib.Path(value)
    if not path.is_absolute():
        path = root / path
    errors, executed_pairs = [], set()
    try:
        receipt = json.loads(path.read_text())
    except Exception:
        return [f'invalid Python-free execution receipt: {value}'], executed_pairs
    if not isinstance(receipt, dict) or receipt.get('schema') != 1:
        errors.append('Python-free execution receipt must use schema 1')
        return errors, executed_pairs
    if (not isinstance(receipt.get('revision'), str) or
            not re.fullmatch(r'[0-9a-f]{40}', receipt['revision'])):
        errors.append('Python-free execution receipt must name the exact 40-digit commit revision')
    elif receipt['revision'] != expected_revision:
        errors.append('Python-free execution receipt revision does not match the checkout under review')
    if receipt.get('exit_code') != 0 or receipt.get('signal') is not None or receipt.get('error') is not None:
        errors.append('Python-free execution receipt is not a passing isolated run')
    boundary = receipt.get('boundary')
    if not isinstance(boundary, str) or 'host network namespace' not in boundary or 'does not enforce loopback-only' not in boundary:
        errors.append('Python-free execution receipt must describe host-network sharing accurately')
    files = receipt.get('files')
    cases = receipt.get('cases')
    if (not isinstance(files, list) or not files or len(set(files)) != len(files) or
            any(not isinstance(name, str) or name.startswith('/') or '..' in pathlib.PurePosixPath(name).parts or
                not name.startswith('test/production/') or not name.endswith('.test.ts') for name in files)):
        errors.append('Python-free execution receipt has an empty or invalid production file list')
        files = []
    if not isinstance(cases, dict) or sorted(cases) != sorted(files):
        errors.append('Python-free execution receipt cases do not exactly match its file list')
        cases = {}
    manifest_path = root / 'ts/test/python-free-manifest.json'
    try:
        manifest = json.loads(manifest_path.read_text())
    except Exception:
        manifest = None
    if (not isinstance(manifest, list) or not manifest or len(set(manifest)) != len(manifest) or
            any(not isinstance(name, str) for name in manifest)):
        errors.append('Python-free release manifest is missing, empty or invalid')
    else:
        omitted = sorted(set(manifest) - set(files))
        if omitted:
            errors.append('Python-free execution receipt omits release manifest files: ' + ' '.join(omitted))
    for name in files:
        test_path = root / 'ts' / name
        if not test_path.exists():
            errors.append(f'Python-free execution receipt names missing test file {name}')
            continue
        raw = test_path.read_text()
        def mask(match):
            value = match[0]
            return re.sub(r'[^\n]', ' ', value) if value.startswith(('//', '/*', '`')) else value
        masked = TS_LEXEMES.sub(mask, raw)
        if (name.removeprefix('test/') in CONTROLLER_TS_FILES or CONTROLLER_SCENARIO_IMPORT.search(masked) or
                'python3' in masked or 'entry-http-fixture' in masked):
            errors.append(f'Python-free execution receipt includes Python-invoking file {name}')
        got = cases.get(name)
        if (not isinstance(got, list) or len(set(got)) != len(got) or
                any(not isinstance(case, str) or not re.fullmatch(r'[A-Z]\d+', case) for case in got)):
            errors.append(f'Python-free execution receipt case list is invalid for {name}')
        else:
            executed_pairs.update((name, case) for case in got)
    return errors, executed_pairs


def ordered(cases):
    return sorted(cases, key=lambda c: (c[0], int(c[1:])))


def spec_locations(root=ROOT):
    paths = [root / 'docs/spec' / name for name in SPEC_FILES]
    locations = {}
    for path in paths:
        if not path.exists():
            continue
        for number, line in enumerate(path.read_text().splitlines(), 1):
            match = re.match(r'^\| ([A-Z]\d+) \|', line)
            if match:
                locations.setdefault(match[1], []).append(f'{path.name}:{number}')
    return locations


def spec_cases(root=ROOT):
    return ordered(spec_locations(root))


def deferred(case):
    return case[0] in 'DE' or case == 'N6'


def pilot_target(case):
    # The corrected pilot gate is all-TypeScript. Python controller/runner
    # tests are retained as comparison evidence but are not release evidence.
    return 'ts-store'


def controller_case(case):
    number = int(case[1:])
    return case[0] in 'ABLX' or (case[0] == 'J' and number in {3, 4, 6, 7, 8, 9, 10})


def case_map(root):
    path = root / 'docs/spec/TYPESCRIPT-CASE-MAP.md'
    if not path.exists():
        return {}, ['controller case map missing: docs/spec/TYPESCRIPT-CASE-MAP.md']
    rows = {}
    errors = []
    for number, line in enumerate(path.read_text().splitlines(), 1):
        match = re.match(r'^\| `([A-Z]\d+)` \| `(ts/test/production/[^`]+\.test\.ts)` \|', line)
        if not match:
            continue
        case, test_file = match.groups()
        if case in rows:
            errors.append(f'duplicate controller case map entry {case}: TYPESCRIPT-CASE-MAP.md:{number}')
            continue
        rows[case] = test_file
    return rows, errors


def supersessions(root):
    path = root / 'docs/spec/PILOT-SPEC.md'
    if not path.exists():
        return {}
    # The separate applicability table is not a case-status system.
    return dict(re.findall(r'^\| baseline ([A-Z]\d+) \| ([A-Z]\d+) \|',
                           path.read_text(), re.M))


def evidence(root=ROOT):
    found = {kind: set() for kind in KINDS}
    production_locations = {}
    errors = []
    for path in sorted((root / 'tests').glob('test_*.py')):
        tree = ast.parse(path.read_text(), filename=str(path))
        parents = {child: parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)}
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            match = re.match(r'test_([A-Z]\d+)_', node.name)
            if not match:
                continue
            case = match[1]
            decorators = list(node.decorator_list)
            parent = parents.get(node)
            while parent is not None:
                if isinstance(parent, ast.ClassDef):
                    decorators.extend(parent.decorator_list)
                parent = parents.get(parent)
            if any('skip' in ast.unparse(d).lower() or 'expectedFailure' in ast.unparse(d)
                   for d in decorators):
                errors.append(f'{path.name}: {case} cannot use a skip/expected-failure decorator')
                continue
            kind = ('python-controller' if case.startswith('A') or path.name in CONTROLLER_FILES else
                    'python-store' if case[0] in SERVICE_PREFIXES else 'python-model')
            found[kind].add(case)
    for path in sorted((root / 'ts/test').rglob('*.test.ts')):
        raw_source = path.read_text()
        # Remove comments and template bodies, preserving offsets/newlines and
        # quoted strings. Thus example test names in comments are not evidence.
        def mask(match):
            value = match[0]
            return re.sub(r'[^\n]', ' ', value) if value.startswith(('//', '/*', '`')) else value
        source = TS_LEXEMES.sub(mask, raw_source)
        invokes_python = 'python3' in source or 'entry-http-fixture' in source
        for match in TS_CASE.finditer(source):
            case = match['id']
            tail = source[match.end():]
            if match['method'] or not re.match(r'\s*(?:async\s*)?\([^)]*\)\s*=>', tail):
                errors.append(f'{path.relative_to(root)}: {case} requires an unconditional callback')
                continue
            relative = path.relative_to(root / 'ts/test')
            kind = ('python-controller' if relative.as_posix() in CONTROLLER_TS_FILES or CONTROLLER_SCENARIO_IMPORT.search(source) else
                    {'model': 'ts-model', 'production': 'ts-store'}.get(relative.parts[0]))
            if kind is None:
                errors.append(f'{relative}: named cases belong in model/ or production/')
                continue
            found[kind].add(case)
            if kind == 'ts-store' and not invokes_python:
                production_locations.setdefault(case, set()).add(path.relative_to(root).as_posix())
    return found, errors, production_locations


def tested_cases(root=ROOT):
    found, _, _ = evidence(root)
    return set().union(*found.values())


def main(argv=None, root=ROOT):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--release', choices=['pilot'])
    parser.add_argument('--python-free-receipt')
    parser.add_argument('--expected-revision')
    args = parser.parse_args(argv)
    locations = spec_locations(root)
    spec = set(locations)
    found, errors, production_locations = evidence(root)
    for case in ordered(locations):
        if len(locations[case]) > 1:
            errors.append(f'duplicate spec case {case}: ' + ', '.join(locations[case]))
    tested = set().union(*found.values())
    unknown = tested - spec
    if unknown:
        errors.append('tests naming unknown cases: ' + ' '.join(ordered(unknown)))
    pilot_spec = root / 'docs/spec/PILOT-SPEC.md'
    model_cases = set(re.findall(r'^\| ([A-Z]\d+) \|', pilot_spec.read_text(), re.M)) if pilot_spec.exists() else set()
    missing_model = model_cases - found['ts-model']
    if (args.check or args.release) and missing_model:
        errors.append('independent TS model tests missing for ' + ' '.join(ordered(missing_model)))
    mapped, map_errors = case_map(root)
    errors.extend(map_errors)
    for case in ordered(mapped):
        if case not in spec:
            errors.append(f'controller case map names unknown case {case}')
        elif not controller_case(case):
            errors.append(f'controller case map names non-controller case {case}')
    unmapped = {case for case in spec if controller_case(case)} - mapped.keys()
    if unmapped:
        errors.append('controller case map missing entries for ' + ' '.join(ordered(unmapped)))
    replacements = supersessions(root)
    for old, new in replacements.items():
        if old not in spec or new not in spec or old == new or deferred(new) or new in replacements:
            errors.append(f'invalid pilot supersession: {old} -> {new}')
    mvp = {case for case in spec if not deferred(case)}
    missing = mvp - tested
    print(f'spec cases: {len(spec)}, with tests: {len(tested & spec)}, '
          f'without: {len(spec - tested)}')
    for kind in KINDS:
        print(f'{kind}: {len(found[kind] & spec)}')
    print(f'fixed-price MVP cases: {len(mvp)}, without tests: {len(missing)}')
    if missing:
        print('missing:', ' '.join(ordered(missing)))
    if args.check and missing:
        errors.append('check failed: every fixed-price MVP case needs a test')
    if args.release:
        required = mvp - {case for case in mvp if case.startswith('Y')} - replacements.keys()
        def credited(case):
            if controller_case(case):
                expected = mapped.get(case)
                return expected is not None and expected in production_locations.get(case, set())
            return case in production_locations
        gaps = {case for case in required if not credited(case)}
        print(f'pilot production cases: {len(required)}, without production tests: {len(gaps)}')
        if gaps:
            errors.append('release blocked: production tests missing for ' + ' '.join(ordered(gaps)))
        if not args.python_free_receipt:
            errors.append('release blocked: Python-free execution receipt required')
        else:
            expected_revision = args.expected_revision
            if expected_revision is None:
                revision = subprocess.run(['git', '-C', str(root), 'rev-parse', 'HEAD'], text=True,
                                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                expected_revision = revision.stdout.strip() if revision.returncode == 0 else ''
            if not re.fullmatch(r'[0-9a-f]{40}', expected_revision or ''):
                errors.append('release blocked: expected checkout revision unavailable')
                expected_revision = '0' * 40
            receipt_errors, executed_pairs = python_free_receipt(root, args.python_free_receipt, expected_revision)
            errors.extend(receipt_errors)
            unexecuted = set()
            for case in required:
                if not credited(case):
                    continue
                if controller_case(case):
                    pair = (mapped[case].removeprefix('ts/'), case)
                    if pair not in executed_pairs:
                        unexecuted.add(case)
                elif not any((location.removeprefix('ts/'), case) in executed_pairs
                             for location in production_locations.get(case, set())):
                    unexecuted.add(case)
            if unexecuted:
                errors.append('release blocked: credited cases absent from Python-free execution receipt: ' +
                              ' '.join(ordered(unexecuted)))
    for error in errors:
        print(error)
    return int(bool(errors))


if __name__ == '__main__':
    sys.exit(main())
