// The scheduled refresh starts these scripts as separate processes, so no
// import names them and no site or Worker build notices when one is gone.
// Each is started here the way its caller starts it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function withTemp(check) {
  const dir = mkdtempSync(join(tmpdir(), "scheduled-entry-"));
  try {
    check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Stands in for the DuckDB package, which only the warehouse environment has.
// Every query answers seven; a COPY leaves the file it names behind.
const DUCKDB_STUB = `
import re
class _Connection:
    description = [("n",)]
    def execute(self, sql, *args):
        copied = re.search(r"\\) TO '([^']+)'", sql)
        if copied:
            open(copied.group(1), "w").write("parquet")
        return self
    def fetchall(self):
        return [(7,)]
    def fetchone(self):
        return (7,)
    def close(self):
        pass
def connect(*args, **kwargs):
    return _Connection()
`;

function withDuckdbStub(check) {
  withTemp((dir) => {
    writeFileSync(join(dir, "duckdb.py"), DUCKDB_STUB);
    mkdirSync(join(dir, "duckdb"));
    writeFileSync(join(dir, "duckdb/cityscroll.duckdb"), "");
    check(dir, { ...process.env, PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: "1", CITYSCROLL_WAREHOUSE_ROOT: dir });
  });
}

test("the installed-code sync hands the synced checkout to the sync module", () => {
  withTemp((dir) => {
    const python = join(dir, "python");
    writeFileSync(python, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(python, 0o755);
    const run = (env) => spawnSync(join(ROOT, "ops/dagster/sync-installed-code.sh"), [], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...env },
    });
    const env = { CITYSCROLL_REPO: dir, CITYSCROLL_DAGSTER_WORKSPACE: join(dir, "checkout"), CITYSCROLL_DAGSTER_PYTHON: python };
    const synced = run(env);
    assert.equal(synced.status, 0, synced.stderr);
    assert.deepEqual(synced.stdout.trim().split("\n"), [
      "-m", "cityscroll_dagster.installed_sync", "--sync-checkout", "--workspace", join(dir, "checkout"),
    ]);
    // Without the checkout it stops before it starts anything.
    const { CITYSCROLL_DAGSTER_WORKSPACE: _omitted, ...incomplete } = env;
    const refused = run(incomplete);
    assert.notEqual(refused.status, 0);
    assert.equal(refused.stdout, "");
  });
});

test("the warehouse query seam reads rows from the script it starts", () => {
  withDuckdbStub((dir, env) => {
    const program = `
      import { queryWarehouse } from ${JSON.stringify(join(ROOT, "warehouse/lib/query.mjs"))};
      console.log(JSON.stringify(queryWarehouse("SELECT COUNT(*) AS n FROM awards", { python: "python3" })));
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", program], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [{ n: 7 }]);
  });
});

test("the ingest's conversion step writes the parquet file and the receipt the ingest reads", () => {
  withDuckdbStub((dir, env) => {
    const [csv, parquet, meta] = ["awards.csv", "awards.parquet", "meta.json"].map((name) => join(dir, name));
    writeFileSync(csv, "PIN\n1\n");
    // The arguments warehouse/scripts/ingest.py passes.
    const result = spawnSync("python3", [
      join(ROOT, "warehouse/scripts/_convert_main.py"),
      "--csv", csv, "--parquet", parquet, "--threads", "1", "--meta-out", meta,
    ], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(parquet));
    const receipt = JSON.parse(readFileSync(meta, "utf8"));
    assert.equal(receipt.parquet_path, parquet);
    assert.equal(receipt.row_count, 7);
  });
});
