// The scheduled refresh starts these scripts as separate processes, so no
// import names them and no site or Worker build notices when one is gone.
// Each is started here the way its caller starts it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("the installed-code sync module exposes its --sync-checkout CLI entry point", () => {
  const result = spawnSync("python3", ["-m", "cityscroll_dagster.installed_sync", "--help"], {
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: join(ROOT, "ops/dagster"), PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--sync-checkout/);
  assert.match(result.stdout, /--workspace/);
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
      join(ROOT, "warehouse/scripts/convert_parquet.py"),
      "--csv", csv, "--parquet", parquet, "--threads", "1", "--meta-out", meta,
    ], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(parquet));
    const receipt = JSON.parse(readFileSync(meta, "utf8"));
    assert.equal(receipt.parquet_path, parquet);
    assert.equal(receipt.row_count, 7);
  });
});
