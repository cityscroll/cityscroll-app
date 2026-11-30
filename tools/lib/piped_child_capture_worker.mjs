import { workerData } from "node:worker_threads";
import { capturePipedChild } from "./piped_child_capture.mjs";

const { port, sab, command, args, input, maxBufferBytes, timeoutMs } = workerData;
const flag = new Int32Array(sab);

try {
  const result = await capturePipedChild({ command, args, input, maxBufferBytes, timeoutMs });
  port.postMessage({
    ok: true,
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error ? { message: result.error.message, code: result.error.code || "ERR_PIPED_CHILD" } : null,
  });
} catch (error) {
  try {
    port.postMessage({
      ok: false,
      error: { message: String(error?.message || error), code: error?.code || "ERR_PIPED_CHILD" },
    });
  } catch {
    // The parent times out when no message arrives.
  }
} finally {
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
  try { port.close(); } catch { /* already closed */ }
}
