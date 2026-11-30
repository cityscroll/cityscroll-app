import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runPythonParser } from '../tools/verify_engine_app_boundary.mjs';

const PIPE_FLOOR_BYTES = 64 * 1024;
const ROUNDS = 40;
const CHUNK_BYTES = 8192;
const STDIN_BYTES = 256 * 1024;

// The child writes both streams well past a pipe buffer before it finishes
// reading stdin. A parent that writes all of stdin before reading, or that
// reads only after the child exits, blocks once either pipe fills.
const PIPE_FILLER = `
import sys
chunk = b"x" * ${CHUNK_BYTES}
seen = 0
for _ in range(${ROUNDS}):
    sys.stdout.buffer.write(chunk)
    sys.stdout.buffer.flush()
    sys.stderr.buffer.write(chunk)
    sys.stderr.buffer.flush()
    block = sys.stdin.buffer.read(1024)
    seen += len(block)
rest = sys.stdin.buffer.read()
seen += len(rest)
sys.stdout.buffer.write(str(seen).encode("ascii"))
sys.stdout.buffer.flush()
`;

test('source-boundary python parsers do not spawn a blocking python child', () => {
  const source = readFileSync(new URL('../tools/verify_engine_app_boundary.mjs', import.meta.url), 'utf8');
  assert.match(source, /runPythonParser\(PYTHON_AST_OBSERVER/);
  assert.match(source, /runPythonParser\(script, source/);
  assert.doesNotMatch(source, /spawnSync\(\s*['"]python3['"]/);
  const helper = readFileSync(new URL('../tools/lib/piped_child_capture.mjs', import.meta.url), 'utf8');
  assert.match(helper, /stdout\.on\(\s*['"]data['"]/);
  assert.match(helper, /stderr\.on\(\s*['"]data['"]/);
  assert.doesNotMatch(helper, /\b(?:spawnSync|writeSync)\b/);
});

test('a python parser that fills both pipes still finishes within a bounded time', { timeout: 20_000 }, () => {
  const input = 'a'.repeat(STDIN_BYTES);
  const started = performance.now(); // test-clock: allow-real-clock hang bound for a full pipe
  const result = runPythonParser(PIPE_FILLER, input, {
    maxBufferBytes: 8 * 1024 * 1024,
    timeoutMs: 8_000,
  });
  const elapsed = performance.now() - started; // test-clock: allow-real-clock hang bound for a full pipe
  assert.equal(result.error, null);
  assert.equal(result.status, 0);
  assert.ok(result.stdout.length > PIPE_FLOOR_BYTES, `stdout ${result.stdout.length}`);
  assert.ok(result.stderr.length > PIPE_FLOOR_BYTES, `stderr ${result.stderr.length}`);
  assert.equal(result.stderr.length, ROUNDS * CHUNK_BYTES);
  assert.ok(result.stdout.endsWith(String(STDIN_BYTES)));
  assert.ok(elapsed < 10_000, `elapsed ${elapsed}`);
});
