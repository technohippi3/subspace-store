"""The release gate must not mistake model/baseline names for TS production."""

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from tools import case_coverage as coverage


class Coverage(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.write('docs/spec/PAYMENT-SPEC.md', '| P1 | scenario |\n| A1 | scenario |\n')
        self.write('tests/test_baseline.py', 'def test_P1_baseline(): pass\n')
        self.write('tests/test_runner.py', 'def test_A1_controller(): pass\n')
        self.write('docs/spec/TYPESCRIPT-CASE-MAP.md',
                   '| `A1` | `ts/test/production/controller-send-cases.test.ts` | replacement |\n')

    def write(self, name, source):
        target = self.root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(source)

    def receipt(self, mapping):
        data = {'schema': 1, 'revision': '0' * 40, 'exit_code': 0, 'signal': None, 'error': None,
                'files': sorted(mapping), 'cases': {name: sorted(set(ids)) for name, ids in mapping.items()},
                'boundary': 'host network namespace shared; does not enforce loopback-only access'}
        self.write('python-free-receipt.json', json.dumps(data))
        self.write('ts/test/python-free-manifest.json', json.dumps(sorted(mapping)))

    def run_gate(self, *args):
        args = list(args)
        receipt = self.root / 'python-free-receipt.json'
        if '--release' in args and receipt.exists():
            args.extend(['--python-free-receipt', str(receipt), '--expected-revision', '0' * 40])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = coverage.main(args, root=self.root)
        return result, out.getvalue()

    def test_models_and_python_baseline_cannot_satisfy_release(self):
        self.write('ts/test/model/pilot.test.ts', 'test("P1: model", () => {});')
        self.assertEqual(self.run_gate('--check')[0], 0)
        result, text = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('P1', text)
        self.write('ts/test/production/store.test.ts', 'test("P1: runtime", async () => {});')
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 1)
        self.write('ts/test/production/controller-send-cases.test.ts', 'test("A1: TypeScript controller", async () => {});')
        self.receipt({'test/production/controller-send-cases.test.ts': ['A1'],
                      'test/production/store.test.ts': ['P1']})
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 0)

    def test_duplicate_spec_definitions_fail_despite_a_passing_named_test(self):
        self.write('docs/spec/ENTRY-RECOVERY.md', '| A1 | unrelated new rule |\n')
        for arguments in ((), ('--check',), ('--release', 'pilot')):
            result, text = self.run_gate(*arguments)
            self.assertEqual(result, 1)
            self.assertIn('duplicate spec case A1', text)
            self.assertIn('PAYMENT-SPEC.md:2', text)
            self.assertIn('ENTRY-RECOVERY.md:1', text)

    def test_unknown_typescript_ids_and_arguments_fail(self):
        self.write('ts/test/model/pilot.test.ts', 'test("K99: unknown", () => {});')
        result, text = self.run_gate('--check')
        self.assertEqual(result, 1)
        self.assertIn('unknown cases: K99', text)
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.run_gate('--relese', 'pilot')

    def test_comments_skips_and_unclassified_tests_are_not_evidence(self):
        self.write('ts/test/model/pilot.test.ts', '''
/* test("K99: example", () => {}); */
// test("K98: example", () => {});
const example = `
test("K97: example", () => {});
`;
''')
        self.assertEqual(self.run_gate('--check')[0], 0)
        for source in ['test.skip("P1: skipped", () => {});',
                       'test("P1: skipped", { skip: true }, () => {});',
                       'test.only("P1: focused", () => {});']:
            self.write('ts/test/model/pilot.test.ts', source)
            self.assertEqual(self.run_gate('--check')[0], 1)
        self.write('ts/test/model/pilot.test.ts', '')
        self.write('ts/test/loose.test.ts', 'test("P1: wrong directory", () => {});')
        self.assertEqual(self.run_gate('--check')[0], 1)

    def test_supersession_requires_real_known_replacement_production_case(self):
        self.write('docs/spec/PILOT-SPEC.md', '| K1 | new rule |\n| baseline P1 | K1 |\n')
        self.write('ts/test/model/pilot.test.ts', 'test("K1: model", () => {});')
        self.assertEqual(self.run_gate('--check')[0], 0)
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 1)
        self.write('ts/test/production/store.test.ts', 'test("K1: runtime", () => {});')
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 1)
        self.write('ts/test/production/controller-send-cases.test.ts', 'test("A1: TypeScript controller", () => {});')
        self.receipt({'test/production/controller-send-cases.test.ts': ['A1'],
                      'test/production/store.test.ts': ['K1']})
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 0)
        self.write('docs/spec/PILOT-SPEC.md', '| K1 | new rule |\n| baseline P1 | K99 |\n')
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 1)

    def test_python_comments_and_skipped_classes_do_not_supply_coverage(self):
        self.write('tests/test_baseline.py', '# def test_P1_example(): pass\n')
        self.assertEqual(self.run_gate('--check')[0], 1)
        self.write('tests/test_baseline.py',
                   '@unittest.skip("unbuilt")\nclass Cases:\n    def test_P1_skipped(self): pass\n')
        self.assertEqual(self.run_gate('--check')[0], 1)

    def test_pilot_cases_require_independent_ts_model_evidence(self):
        self.write('docs/spec/PILOT-SPEC.md', '| K1 | pilot rule |\n')
        self.write('tests/test_pilot.py', 'def test_K1_python(): pass\n')
        self.write('ts/test/production/store.test.ts', 'test("K1: production", () => {});')
        result, text = self.run_gate('--check')
        self.assertEqual(result, 1)
        self.assertIn('independent TS model tests missing for K1', text)
        self.write('ts/test/model/pilot.test.ts', 'test("K1: model", () => {});')
        self.assertEqual(self.run_gate('--check')[0], 0)


    def test_typescript_comparison_file_invoking_python_cannot_satisfy_release(self):
        self.write('docs/spec/PAYMENT-SPEC.md', '| P1 | scenario |\n')
        self.write('docs/spec/TYPESCRIPT-CASE-MAP.md', '')
        self.write('tests/test_runner.py', '')
        for source_prefix in ['const command = "python3 comparison-helper.py";',
                              'import { controller } from "./entry-http-fixture.ts";']:
            self.write('ts/test/production/store.test.ts',
                       f'{source_prefix}\ntest("P1: TypeScript comparison wrapper", () => {{}});')
            self.assertEqual(self.run_gate('--check')[0], 0)
            result, output = self.run_gate('--release', 'pilot')
            self.assertEqual(result, 1)
            self.assertIn('production tests missing for P1', output)
        self.write('ts/test/production/store.test.ts',
                   '// python3 and entry-http-fixture mentions in comments are not invocations\n'
                   'test("P1: TypeScript production", () => {});')
        self.receipt({'test/production/store.test.ts': ['P1']})
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 0)


    def test_python_free_receipt_is_required_and_must_match_the_executed_cases(self):
        self.write('docs/spec/PAYMENT-SPEC.md', '| P1 | scenario |\n')
        self.write('docs/spec/TYPESCRIPT-CASE-MAP.md', '')
        self.write('tests/test_baseline.py', '')
        self.write('tests/test_runner.py', '')
        self.write('ts/test/production/store.test.ts', 'test("P1: TypeScript production", () => {});')
        result, output = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('Python-free execution receipt required', output)
        self.receipt({'test/production/store.test.ts': ['P1']})
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 0)
        self.write('python-free-receipt.json', json.dumps({'schema': 1, 'revision': 'uncommitted', 'exit_code': 0,
            'signal': None, 'error': None, 'files': ['test/production/store.test.ts'],
            'cases': {'test/production/store.test.ts': ['P1']},
            'boundary': 'host network namespace shared; does not enforce loopback-only access'}))
        result, output = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('exact 40-digit commit revision', output)
        self.write('python-free-receipt.json', json.dumps({'schema': 1, 'revision': '0' * 40, 'exit_code': 0,
            'signal': None, 'error': None, 'files': ['test/production/store.test.ts'],
            'cases': {'test/production/store.test.ts': ['bad-id']},
            'boundary': 'host network namespace shared; does not enforce loopback-only access'}))
        result, output = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('case list is invalid', output)
        self.write('python-free-receipt.json', json.dumps({'schema': 1, 'revision': '0' * 40, 'exit_code': 0,
            'signal': None, 'error': None, 'files': [], 'cases': {}, 'boundary': 'host network namespace shared; does not enforce loopback-only access'}))
        result, output = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('empty or invalid production file list', output)



    def test_release_receipt_must_cover_the_complete_python_free_manifest(self):
        self.write('docs/spec/PAYMENT-SPEC.md', '| P1 | scenario |\n')
        self.write('docs/spec/TYPESCRIPT-CASE-MAP.md', '')
        self.write('tests/test_baseline.py', '')
        self.write('tests/test_runner.py', '')
        self.write('ts/test/production/store.test.ts', 'test("P1: TypeScript production", () => {});')
        self.write('ts/test/production/controller-runner-send.test.ts', 'test("operator behavior", () => {});')
        self.receipt({'test/production/store.test.ts': ['P1'],
                      'test/production/controller-runner-send.test.ts': []})
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 0)
        data = json.loads((self.root / 'python-free-receipt.json').read_text())
        data['files'] = ['test/production/store.test.ts']
        data['cases'] = {'test/production/store.test.ts': ['P1']}
        self.write('python-free-receipt.json', json.dumps(data))
        result, output = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('omits release manifest files: test/production/controller-runner-send.test.ts', output)

    def test_python_free_receipt_requires_the_checkout_revision_and_exact_file_pair(self):
        self.write('docs/spec/PAYMENT-SPEC.md', '| B1 | binding |\n')
        self.write('docs/spec/TYPESCRIPT-CASE-MAP.md',
                   '| `B1` | `ts/test/production/controller-send-cases.test.ts` | replacement |\n')
        self.write('tests/test_baseline.py', '')
        self.write('tests/test_runner.py', '')
        self.write('ts/test/production/controller-send-cases.test.ts', 'test("B1: controller", () => {});')
        self.write('ts/test/production/other.test.ts', 'test("B1: wrong file", () => {});')
        self.receipt({'test/production/controller-send-cases.test.ts': ['B1']})
        data = json.loads((self.root / 'python-free-receipt.json').read_text())
        data['revision'] = '1' * 40
        self.write('python-free-receipt.json', json.dumps(data))
        result, output = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('does not match the checkout under review', output)
        data['revision'] = '0' * 40
        data['files'] = ['test/production/other.test.ts']
        data['cases'] = {'test/production/other.test.ts': ['B1']}
        self.write('python-free-receipt.json', json.dumps(data))
        result, output = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('credited cases absent', output)
        self.receipt({'test/production/controller-send-cases.test.ts': ['B1']})
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 0)

    def test_same_id_store_only_test_cannot_satisfy_a_mapped_controller_case(self):
        self.write('docs/spec/PAYMENT-SPEC.md', '| B1 | binding |\n')
        self.write('docs/spec/TYPESCRIPT-CASE-MAP.md',
                   '| `B1` | `ts/test/production/controller-send-cases.test.ts` | replacement |\n')
        self.write('tests/test_baseline.py', '')
        self.write('tests/test_runner.py', '')
        self.write('ts/test/production/store.test.ts', 'test("B1: store-only same ID", () => {});')
        result, output = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('production tests missing for B1', output)
        self.write('ts/test/production/controller-send-cases.test.ts', 'test("B1: TypeScript controller boundary", () => {});')
        self.receipt({'test/production/controller-send-cases.test.ts': ['B1']})
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 0)

    def test_python_controller_comparison_cannot_satisfy_the_all_typescript_release(self):
        self.write('docs/spec/PAYMENT-SPEC.md', '| B1 | binding |\n| J1 | refund restore |\n')
        self.write('docs/spec/TYPESCRIPT-CASE-MAP.md',
                   '| `B1` | `ts/test/production/controller-send-cases.test.ts` | replacement |\n')
        self.write('tests/test_runner.py', 'def test_B1_python_controller(): pass\n')
        self.write('tests/test_baseline.py', 'def test_J1_model(): pass\n')
        self.write('ts/test/production/controller-cases.test.ts', 'test("B1: Python comparison boundary", () => {});')
        result, output = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('production tests missing for B1 J1', output)
        self.write('ts/test/production/controller-send-cases.test.ts', 'test("B1: TypeScript controller boundary", () => {});')
        result, output = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('production tests missing for J1', output)
        self.write('ts/test/production/indirect.test.ts',
                   'import { runCase } from "./issuance-deficit-scenarios.mjs";\n'
                   'test("J1: comparison wrapper", async (t) => { await runCase("J1", t); });')
        self.receipt({'test/production/controller-send-cases.test.ts': ['B1'],
                      'test/production/indirect.test.ts': ['J1']})
        result, output = self.run_gate('--release', 'pilot')
        self.assertEqual(result, 1)
        self.assertIn('production tests missing for J1', output)
        self.assertIn('includes Python-invoking file test/production/indirect.test.ts', output)
        self.write('ts/test/production/refund-journal-cases.test.ts', 'test("J1: real refund store", () => {});')
        self.receipt({'test/production/controller-send-cases.test.ts': ['B1'],
                      'test/production/refund-journal-cases.test.ts': ['J1']})
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 0)
        self.write('ts/test/production/controller-send-cases.test.ts', '')
        self.assertEqual(self.run_gate('--release', 'pilot')[0], 1)
