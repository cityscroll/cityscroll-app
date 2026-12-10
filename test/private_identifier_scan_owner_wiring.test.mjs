import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GUARD = join(ROOT, "tools/inverse_control_plane_guard.mjs");
const PREFLIGHT = join(ROOT, "tools/preflight-required-checks.sh");

/**
 * This test drives the scan through its real entry point against the actual
 * repository tree (inverse_control_plane_guard.mjs has no root override), so
 * the term must not appear anywhere in tracked content — including this file's
 * own source, which a hardcoded literal would put right back in scope. Minting
 * it at run time keeps the guarantee without a scratch-repo fixture.
 */
const SENTINEL = `zzqxownerwiringsentinel-${randomUUID()}`;

test("preflight wires the owner-controlled private-identifier scan behind a documented default path", () => {
  const source = readFileSync(PREFLIGHT, "utf8");
  assert.match(source, /PRIVATE_IDENTIFIER_TERMS_FILE:-\$HOME\/\.config\/estate\/private-terms\.txt/);
  assert.match(source, /--private --private-identifier-terms "\$PRIVATE_IDENTIFIER_TERMS_FILE"/);
  // The default path is documented, but never treated as required: without the
  // file, preflight must not fail closed for every contributor who lacks it.
  assert.match(source, /skipping the private-mode gate/);
  // The identical public-mode call runs first (that is CI's shape); the
  // private-mode call is strictly additional, never a replacement for it.
  const publicCallIndex = source.indexOf("node tools/inverse_control_plane_guard.mjs --check --all\n");
  const privateCallIndex = source.indexOf("--private --private-identifier-terms");
  assert.ok(publicCallIndex >= 0 && privateCallIndex > publicCallIndex);
});

test("through the same entry point preflight calls, an owner-supplied term set yields a real status, not SKIPPED", () => {
  const directory = mkdtempSync(join(tmpdir(), "private-identifier-owner-wiring-"));
  try {
    const termsFile = join(directory, "terms.txt");
    const pathsFile = join(directory, "paths.txt");
    writeFileSync(termsFile, `${SENTINEL}\n`);
    writeFileSync(pathsFile, "test/private_identifier_scan_owner_wiring.test.mjs\n");
    const stdout = execFileSync(
      process.execPath,
      [GUARD, "--check", "--paths-file", pathsFile, "--private", "--private-identifier-terms", termsFile],
      { cwd: ROOT, encoding: "utf8" },
    );
    const receipt = JSON.parse(stdout);
    assert.equal(receipt.private_identifier_scan.status, "PASS");
    assert.notEqual(receipt.private_identifier_scan.status, "SKIPPED");
    assert.equal(receipt.private_identifier_scan.private_terms_supplied, true);
    assert.equal(receipt.private_identifier_scan.scanned_path_count, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
