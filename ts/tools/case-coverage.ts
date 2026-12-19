#!/usr/bin/env node
/** Named spec coverage, separated by implementation and evidence type.
 *
 * TypeScript port of tools/case_coverage.py so pilot release verification
 * runs with Python completely unavailable.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative as relativePath, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");

const SPEC_FILES = [
  "PAYMENT-SPEC.md", "PRIVATE-PURCHASE.md", "PILOT-SPEC.md", "STORAGE-SPEC.md",
  "CHECKOUT-SPEC.md", "CORE-SPEC.md", "REFUND-PREPARATION.md", "REFUND-SENDING.md",
  "REFUND-FAMILIES.md", "REFUND-OBLIGATIONS.md", "REFUND-ESTIMATES.md",
  "EXCESS-DEADLINES.md", "OPERATOR-INSPECTION.md", "REGISTRY-ENTRY.md", "CONTROLLER-PREPARATION.md", "ENTRY-RECOVERY.md",
  "ENTRY-RELEASE.md", "COMMITMENT-TRACKING.md", "CERTIFICATES.md", "FULFILLMENT.md", "RUNTIME.md",
  "ATTENDED-REFUNDS.md", "SUPERSESSION.md", "APPLICATION-RESTORE.md", "RECONCILIATION.md",
  "NETWORK-READINESS.md", "NATIVE-EXPORT.md", "RECOVERY-BACKEND.md", "NATIVE-PACKAGE.md",
] as const;

const KINDS = ["python-model", "python-store", "python-controller", "ts-model", "ts-store"] as const;
type Kind = (typeof KINDS)[number];

const CONTROLLER_FILES = new Set([
  "test_controller_host.py", "test_controller_lock.py",
  "test_runner.py", "test_runner_recovery.py",
  "test_interrupted_broadcast.py", "test_entry_recovery.py", "test_entry_release.py",
  "test_commitment_tracking.py", "test_bound_certificates.py", "test_bound_delivery.py",
  "test_attended_refunds.py", "test_supersession.py", "test_bound_recovery.py", "test_public_pilot.py",
]);
const CONTROLLER_TS_FILES = new Set(["production/controller-cases.test.ts"]);
const CONTROLLER_SCENARIO_IMPORT = /\bfrom\s*["']\.\/(?:controller-case-scenarios|issuance-deficit-scenarios|controller-case-fixture)\.mjs["']/;
const SERVICE_PREFIXES = "VHCASTY";
const TS_LEXEMES = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
const TS_CASE = /^\s*test(?<method>\.(?:skip|todo|only))?\(\s*(?<quote>["'])(?<id>[A-Z]\d+):[^\n]*?\k<quote>\s*,/gm;

function maskTsSource(raw: string): string {
  return raw.replace(TS_LEXEMES, match => {
    if (match.startsWith("//") || match.startsWith("/*") || match.startsWith("`")) {
      return match.replace(/[^\n]/g, " ");
    }
    return match;
  });
}

function maskPythonStringsAndComments(raw: string): string {
  const pyTokens = /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
  return raw.replace(pyTokens, match => {
    if (match.startsWith("#")) return "";
    if (match.startsWith('"""') || match.startsWith("'''")) {
      return '""' + match.replace(/[^\n]/g, "");
    }
    return '""';
  });
}

function ordered(cases: Iterable<string>): string[] {
  return [...cases].sort((a, b) => {
    if (a[0] !== b[0]) return a[0]! < b[0]! ? -1 : 1;
    return Number(a.slice(1)) - Number(b.slice(1));
  });
}

function deferred(caseId: string): boolean {
  return caseId[0] === "D" || caseId[0] === "E" || caseId === "N6";
}

function controllerCase(caseId: string): boolean {
  const num = Number(caseId.slice(1));
  return "ABLX".includes(caseId[0]!) || (caseId[0] === "J" && [3, 4, 6, 7, 8, 9, 10].includes(num));
}

function specLocations(root: string): Map<string, string[]> {
  const locations = new Map<string, string[]>();
  for (const name of SPEC_FILES) {
    const p = join(root, "docs/spec", name);
    if (!existsSync(p)) continue;
    const lines = readFileSync(p, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = /^\| ([A-Z]\d+) \|/.exec(lines[i]!);
      if (m?.[1]) {
        const list = locations.get(m[1]) ?? [];
        list.push(`${name}:${i + 1}`);
        locations.set(m[1], list);
      }
    }
  }
  return locations;
}

function caseMap(root: string): { rows: Map<string, string>; errors: string[] } {
  const p = join(root, "docs/spec/TYPESCRIPT-CASE-MAP.md");
  const rows = new Map<string, string>();
  const errors: string[] = [];
  if (!existsSync(p)) {
    return { rows, errors: ["controller case map missing: docs/spec/TYPESCRIPT-CASE-MAP.md"] };
  }
  const lines = readFileSync(p, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^\| `([A-Z]\d+)` \| `(ts\/test\/production\/[^`]+\.test\.ts)` \|/.exec(lines[i]!);
    if (!m) continue;
    const id = m[1]!;
    const file = m[2]!;
    if (rows.has(id)) {
      errors.push(`duplicate controller case map entry ${id}: TYPESCRIPT-CASE-MAP.md:${i + 1}`);
      continue;
    }
    rows.set(id, file);
  }
  return { rows, errors };
}

function supersessions(root: string): Map<string, string> {
  const p = join(root, "docs/spec/PILOT-SPEC.md");
  const out = new Map<string, string>();
  if (!existsSync(p)) return out;
  for (const m of readFileSync(p, "utf8").matchAll(/^\| baseline ([A-Z]\d+) \| ([A-Z]\d+) \|/gm)) {
    out.set(m[1]!, m[2]!);
  }
  return out;
}

function walkTestTs(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const visit = (cur: string) => {
    for (const e of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(cur, e.name);
      if (e.isDirectory()) visit(full);
      else if (e.isFile() && e.name.endsWith(".test.ts")) out.push(full);
    }
  };
  visit(dir);
  return out;
}

function parsePythonCases(
  filePath: string,
  found: Record<Kind, Set<string>>,
  errors: string[],
): void {
  const fileName = basename(filePath);
  const masked = maskPythonStringsAndComments(readFileSync(filePath, "utf8"));
  const lines = masked.split(/\r?\n/);
  let pendingDecorators: string[] = [];
  const classScopes: { indent: number; decorators: string[] }[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = line.length - line.trimStart().length;
    while (classScopes.length > 0 && indent <= classScopes[classScopes.length - 1]!.indent && !trimmed.startsWith("@")) {
      classScopes.pop();
    }
    if (trimmed.startsWith("@")) {
      pendingDecorators.push(trimmed);
      continue;
    }
    const classMatch = /^class\s+[A-Za-z_][A-Za-z0-9_]*/.exec(trimmed);
    if (classMatch) {
      while (classScopes.length > 0 && indent <= classScopes[classScopes.length - 1]!.indent) {
        classScopes.pop();
      }
      classScopes.push({ indent, decorators: pendingDecorators });
      pendingDecorators = [];
      continue;
    }
    const fnMatch = /^(?:async\s+)?def\s+(test_([A-Z]\d+)_[A-Za-z0-9_]*)\s*\(/.exec(trimmed);
    if (fnMatch) {
      const caseId = fnMatch[2]!;
      const allDecorators = [
        ...pendingDecorators,
        ...classScopes.flatMap(c => c.decorators),
      ];
      pendingDecorators = [];
      const skipped = allDecorators.some(d => d.toLowerCase().includes("skip") || d.includes("expectedFailure"));
      if (skipped) {
        errors.push(`${fileName}: ${caseId} cannot use a skip/expected-failure decorator`);
        continue;
      }
      const kind: Kind = caseId.startsWith("A") || CONTROLLER_FILES.has(fileName)
        ? "python-controller"
        : SERVICE_PREFIXES.includes(caseId[0]!)
          ? "python-store"
          : "python-model";
      found[kind].add(caseId);
      continue;
    }
    if (!line.trimEnd().endsWith("\\")) {
      pendingDecorators = [];
    }
  }
}

function evidence(root: string): {
  found: Record<Kind, Set<string>>;
  errors: string[];
  productionLocations: Map<string, Set<string>>;
} {
  const found: Record<Kind, Set<string>> = {
    "python-model": new Set(),
    "python-store": new Set(),
    "python-controller": new Set(),
    "ts-model": new Set(),
    "ts-store": new Set(),
  };
  const productionLocations = new Map<string, Set<string>>();
  const errors: string[] = [];

  const pyTestsDir = join(root, "tests");
  if (existsSync(pyTestsDir)) {
    const pyFiles = readdirSync(pyTestsDir)
      .filter(n => n.startsWith("test_") && n.endsWith(".py"))
      .sort()
      .map(n => join(pyTestsDir, n));
    for (const p of pyFiles) parsePythonCases(p, found, errors);
  }

  const tsTestsRoot = join(root, "ts/test");
  for (const p of walkTestTs(tsTestsRoot)) {
    const rawSource = readFileSync(p, "utf8");
    const source = maskTsSource(rawSource);
    const invokesPython = source.includes("python3") || source.includes("entry-http-fixture");
    TS_CASE.lastIndex = 0;
    for (const m of source.matchAll(TS_CASE)) {
      const caseId = m.groups?.id ?? "";
      const method = m.groups?.method ?? "";
      const end = (m.index ?? 0) + m[0].length;
      const tail = source.slice(end);
      const relRoot = relativePath(root, p).split("\\").join(posix.sep);
      if (method || !/^\s*(?:async\s*)?\([^)]*\)\s*=>/.test(tail)) {
        errors.push(`${relRoot}: ${caseId} requires an unconditional callback`);
        continue;
      }
      const relTsTest = relativePath(tsTestsRoot, p).split("\\").join(posix.sep);
      const topSeg = relTsTest.split("/")[0] ?? "";
      const kind: Kind | undefined =
        CONTROLLER_TS_FILES.has(relTsTest) || CONTROLLER_SCENARIO_IMPORT.test(source)
          ? "python-controller"
          : topSeg === "model"
            ? "ts-model"
            : topSeg === "production"
              ? "ts-store"
              : undefined;
      if (!kind) {
        errors.push(`${relTsTest}: named cases belong in model/ or production/`);
        continue;
      }
      found[kind].add(caseId);
      if (kind === "ts-store" && !invokesPython) {
        const set = productionLocations.get(caseId) ?? new Set<string>();
        set.add(relRoot);
        productionLocations.set(caseId, set);
      }
    }
  }
  return { found, errors, productionLocations };
}

function pythonFreeReceipt(
  root: string,
  value: string,
  expectedRevision: string,
): { errors: string[]; executedPairs: Set<string> } {
  const p = isAbsolute(value) ? value : join(root, value);
  const errors: string[] = [];
  const executedPairs = new Set<string>();
  let receipt: any;
  try {
    receipt = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return { errors: [`invalid Python-free execution receipt: ${value}`], executedPairs };
  }
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) || receipt.schema !== 1) {
    return { errors: ["Python-free execution receipt must use schema 1"], executedPairs };
  }
  if (typeof receipt.revision !== "string" || !/^[0-9a-f]{40}$/.test(receipt.revision)) {
    errors.push("Python-free execution receipt must name the exact 40-digit commit revision");
  } else if (receipt.revision !== expectedRevision) {
    errors.push("Python-free execution receipt revision does not match the checkout under review");
  }
  if (receipt.exit_code !== 0 || receipt.signal !== null || receipt.error !== null) {
    errors.push("Python-free execution receipt is not a passing isolated run");
  }
  const boundary = receipt.boundary;
  if (
    typeof boundary !== "string" ||
    !boundary.includes("host network namespace") ||
    !boundary.includes("does not enforce loopback-only")
  ) {
    errors.push("Python-free execution receipt must describe host-network sharing accurately");
  }
  let files: string[] = Array.isArray(receipt.files) ? receipt.files : [];
  if (
    !Array.isArray(receipt.files) ||
    files.length === 0 ||
    new Set(files).size !== files.length ||
    files.some(
      n =>
        typeof n !== "string" ||
        n.startsWith("/") ||
        n.split("/").includes("..") ||
        !n.startsWith("test/production/") ||
        !n.endsWith(".test.ts"),
    )
  ) {
    errors.push("Python-free execution receipt has an empty or invalid production file list");
    files = [];
  }
  let cases: Record<string, unknown> =
    receipt.cases && typeof receipt.cases === "object" && !Array.isArray(receipt.cases) ? receipt.cases : {};
  if (
    !receipt.cases ||
    typeof receipt.cases !== "object" ||
    Array.isArray(receipt.cases) ||
    Object.keys(cases).sort().join("\0") !== [...files].sort().join("\0")
  ) {
    errors.push("Python-free execution receipt cases do not exactly match its file list");
    cases = {};
  }
  let manifest: unknown = null;
  try {
    manifest = JSON.parse(readFileSync(join(root, "ts/test/python-free-manifest.json"), "utf8"));
  } catch {
    manifest = null;
  }
  if (
    !Array.isArray(manifest) ||
    manifest.length === 0 ||
    new Set(manifest).size !== manifest.length ||
    manifest.some(n => typeof n !== "string")
  ) {
    errors.push("Python-free release manifest is missing, empty or invalid");
  } else {
    const fileSet = new Set(files);
    const omitted = (manifest as string[]).filter(n => !fileSet.has(n)).sort();
    if (omitted.length > 0) {
      errors.push("Python-free execution receipt omits release manifest files: " + omitted.join(" "));
    }
  }
  for (const name of files) {
    const testPath = join(root, "ts", name);
    if (!existsSync(testPath)) {
      errors.push(`Python-free execution receipt names missing test file ${name}`);
      continue;
    }
    const masked = maskTsSource(readFileSync(testPath, "utf8"));
    const stripped = name.startsWith("test/") ? name.slice("test/".length) : name;
    if (
      CONTROLLER_TS_FILES.has(stripped) ||
      CONTROLLER_SCENARIO_IMPORT.test(masked) ||
      masked.includes("python3") ||
      masked.includes("entry-http-fixture")
    ) {
      errors.push(`Python-free execution receipt includes Python-invoking file ${name}`);
    }
    const got = cases[name];
    if (
      !Array.isArray(got) ||
      new Set(got).size !== got.length ||
      got.some(c => typeof c !== "string" || !/^[A-Z]\d+$/.test(c))
    ) {
      errors.push(`Python-free execution receipt case list is invalid for ${name}`);
    } else {
      for (const c of got as string[]) {
        executedPairs.add(`${name}\0${c}`);
      }
    }
  }
  return { errors, executedPairs };
}

export function runCoverageCli(argv: readonly string[], root = ROOT): number {
  let check = false;
  let release: string | undefined;
  let receiptArg: string | undefined;
  let expectedRevisionArg: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--check") check = true;
    else if (arg === "--release" && argv[i + 1]) release = argv[++i];
    else if (arg === "--python-free-receipt" && argv[i + 1]) receiptArg = argv[++i];
    else if (arg === "--expected-revision" && argv[i + 1]) expectedRevisionArg = argv[++i];
    else throw Error(`unknown or incomplete argument: ${arg}`);
  }
  if (release !== undefined && release !== "pilot") {
    throw Error(`unsupported release: ${release}`);
  }

  const locations = specLocations(root);
  const spec = new Set(locations.keys());
  const { found, errors, productionLocations } = evidence(root);

  for (const c of ordered(locations.keys())) {
    const locs = locations.get(c)!;
    if (locs.length > 1) {
      errors.push(`duplicate spec case ${c}: ${locs.join(", ")}`);
    }
  }

  const tested = new Set<string>();
  for (const s of Object.values(found)) {
    for (const c of s) tested.add(c);
  }

  const unknown = [...tested].filter(c => !spec.has(c));
  if (unknown.length > 0) {
    errors.push("tests naming unknown cases: " + ordered(unknown).join(" "));
  }

  const pilotSpecPath = join(root, "docs/spec/PILOT-SPEC.md");
  const modelCases = new Set<string>();
  if (existsSync(pilotSpecPath)) {
    for (const m of readFileSync(pilotSpecPath, "utf8").matchAll(/^\| ([A-Z]\d+) \|/gm)) {
      modelCases.add(m[1]!);
    }
  }
  const missingModel = [...modelCases].filter(c => !found["ts-model"].has(c));
  if ((check || release) && missingModel.length > 0) {
    errors.push("independent TS model tests missing for " + ordered(missingModel).join(" "));
  }

  const { rows: mapped, errors: mapErrors } = caseMap(root);
  errors.push(...mapErrors);
  for (const c of ordered(mapped.keys())) {
    if (!spec.has(c)) errors.push(`controller case map names unknown case ${c}`);
    else if (!controllerCase(c)) errors.push(`controller case map names non-controller case ${c}`);
  }
  const unmapped = [...spec].filter(c => controllerCase(c) && !mapped.has(c));
  if (unmapped.length > 0) {
    errors.push("controller case map missing entries for " + ordered(unmapped).join(" "));
  }

  const replacements = supersessions(root);
  for (const [oldCase, newCase] of replacements.entries()) {
    if (!spec.has(oldCase) || !spec.has(newCase) || oldCase === newCase || deferred(newCase) || replacements.has(newCase)) {
      errors.push(`invalid pilot supersession: ${oldCase} -> ${newCase}`);
    }
  }

  const mvp = new Set([...spec].filter(c => !deferred(c)));
  const missing = [...mvp].filter(c => !tested.has(c));
  const testedSpecCount = [...spec].filter(c => tested.has(c)).length;

  process.stdout.write(`spec cases: ${spec.size}, with tests: ${testedSpecCount}, without: ${spec.size - testedSpecCount}\n`);
  for (const kind of KINDS) {
    const count = [...found[kind]].filter(c => spec.has(c)).length;
    process.stdout.write(`${kind}: ${count}\n`);
  }
  process.stdout.write(`fixed-price MVP cases: ${mvp.size}, without tests: ${missing.length}\n`);
  if (missing.length > 0) {
    process.stdout.write("missing: " + ordered(missing).join(" ") + "\n");
  }
  if (check && missing.length > 0) {
    errors.push("check failed: every fixed-price MVP case needs a test");
  }

  if (release) {
    const required = new Set([...mvp].filter(c => !c.startsWith("Y") && !replacements.has(c)));
    const credited = (c: string): boolean => {
      if (controllerCase(c)) {
        const expected = mapped.get(c);
        return expected !== undefined && (productionLocations.get(c)?.has(expected) ?? false);
      }
      return productionLocations.has(c);
    };
    const gaps = [...required].filter(c => !credited(c));
    process.stdout.write(`pilot production cases: ${required.size}, without production tests: ${gaps.length}\n`);
    if (gaps.length > 0) {
      errors.push("release blocked: production tests missing for " + ordered(gaps).join(" "));
    }
    if (!receiptArg) {
      errors.push("release blocked: Python-free execution receipt required");
    } else {
      let expectedRev = expectedRevisionArg;
      if (expectedRev === undefined) {
        const git = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" });
        expectedRev = git.status === 0 ? git.stdout.trim() : "";
      }
      if (!/^[0-9a-f]{40}$/.test(expectedRev ?? "")) {
        errors.push("release blocked: expected checkout revision unavailable");
        expectedRev = "0".repeat(40);
      }
      const { errors: recErrors, executedPairs } = pythonFreeReceipt(root, receiptArg, expectedRev!);
      errors.push(...recErrors);
      const unexecuted: string[] = [];
      for (const c of required) {
        if (!credited(c)) continue;
        if (controllerCase(c)) {
          const file = mapped.get(c)!.replace(/^ts\//, "");
          if (!executedPairs.has(`${file}\0${c}`)) unexecuted.push(c);
        } else {
          const locs = productionLocations.get(c) ?? new Set<string>();
          const ok = [...locs].some(loc => executedPairs.has(`${loc.replace(/^ts\//, "")}\0${c}`));
          if (!ok) unexecuted.push(c);
        }
      }
      if (unexecuted.length > 0) {
        errors.push("release blocked: credited cases absent from Python-free execution receipt: " + ordered(unexecuted).join(" "));
      }
    }
  }

  for (const err of errors) {
    process.stdout.write(err + "\n");
  }
  return errors.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = runCoverageCli(process.argv.slice(2));
}
