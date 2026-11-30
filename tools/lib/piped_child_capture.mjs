/**
 * Run a child with stdin plus both output pipes without deadlocking on a full
 * pipe buffer.
 *
 * A pipe holds a limited amount of unread data (64 KiB is the usual floor).
 * If the parent writes all of stdin before reading, or reads only after the
 * child exits, a child that fills stdout or stderr first sleeps on that
 * write. The parent then sleeps on the stdin write or on the exit it will
 * never see. Both processes sit idle, and the pipe between them stays full.
 *
 * Callers that must stay synchronous use capturePipedChildSync. The drain
 * runs on a worker thread so the caller's thread can wait without stalling
 * the loop that reads the pipes.
 */
import { once } from "node:events";
import { spawn } from "node:child_process";
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";

const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

function asBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  return Buffer.from(input == null ? "" : String(input));
}

function takeChunk(state, child, which, chunk) {
  if (state.overflow) return;
  const used = state[which];
  const room = state.maxBufferBytes - used;
  if (room <= 0 || chunk.length > room) {
    state.overflow = which;
    if (room > 0) {
      state.chunks[which].push(chunk.subarray(0, room));
      state[which] = state.maxBufferBytes;
    }
    try { child.kill("SIGKILL"); } catch { /* The child may already be gone. */ }
    return;
  }
  state.chunks[which].push(chunk);
  state[which] += chunk.length;
}

async function writeStdin(child, payload) {
  if (!child.stdin) return;
  try {
    if (payload.length > 0) {
      const accepted = child.stdin.write(payload);
      if (!accepted) {
        // The kernel pipe is full or the stream buffer is above its
        // watermark. Wait for room, but keep the output listeners running.
        // Also stop waiting if the child closes first.
        await Promise.race([
          once(child.stdin, "drain"),
          once(child, "close"),
        ]);
      }
    }
    child.stdin.end();
  } catch {
    // EPIPE when the child exits before the last byte is written.
  }
}

/**
 * Spawn `command` and collect stdout and stderr while `input` is written.
 * Resolves when the child closes, the output cap is hit, or `timeoutMs` elapses.
 */
export async function capturePipedChild({
  command,
  args = [],
  input = "",
  maxBufferBytes = DEFAULT_MAX_BUFFER_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  const state = {
    maxBufferBytes,
    overflow: null,
    spawnError: null,
    stdout: 0,
    stderr: 0,
    chunks: { stdout: [], stderr: [] },
  };
  // A missing executable emits `error` and never produces a close code.
  // Leaving it unhandled crashes the caller instead of returning a result.
  child.on("error", (error) => { state.spawnError = error; });
  // Attach both readers before any stdin byte is written. Otherwise a child
  // that fills one pipe before it finishes stdin blocks, and the parent
  // blocks on the write it is still trying to finish.
  child.stdout.on("data", (chunk) => takeChunk(state, child, "stdout", chunk));
  child.stderr.on("data", (chunk) => takeChunk(state, child, "stderr", chunk));
  const closed = once(child, "close").then(([code, signal]) => ({ kind: "close", code, signal }));
  const payload = asBuffer(input);
  let timer = null;
  let fallback = null;
  try {
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already exited */ }
        resolve({ kind: "timeout" });
      }, timeoutMs);
    });
    const writing = writeStdin(child, payload);
    let winner = await Promise.race([closed, timedOut]);
    // Remember the timeout before waiting for close. The close result
    // replaces `winner`, and a killed child reports SIGKILL rather than
    // the timeout that caused it.
    const killedForTimeout = winner.kind !== "close";
    if (killedForTimeout) {
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
      winner = await Promise.race([
        closed,
        new Promise((resolve) => {
          fallback = setTimeout(() => resolve({ kind: "close", code: null, signal: "SIGKILL" }), 1000);
        }),
      ]);
    }
    await writing;
    const stdout = Buffer.concat(state.chunks.stdout).toString("utf8");
    const stderr = Buffer.concat(state.chunks.stderr).toString("utf8");
    let error = null;
    if (state.spawnError) {
      error = state.spawnError;
      if (!error.code) error.code = "ERR_PIPED_CHILD";
    } else if (state.overflow) {
      error = Object.assign(new Error(`stdio maxBuffer exceeded on ${state.overflow}`), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      });
    } else if (killedForTimeout && winner.code !== 0) {
      error = Object.assign(new Error("piped child timed out"), { code: "ETIMEDOUT" });
    }
    return {
      status: winner.kind === "close" ? winner.code : null,
      signal: winner.kind === "close" ? winner.signal : "SIGKILL",
      stdout,
      stderr,
      error,
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (fallback) clearTimeout(fallback);
  }
}

function failure(message, code) {
  return {
    status: null,
    signal: "SIGKILL",
    stdout: "",
    stderr: "",
    error: Object.assign(new Error(message), { code }),
  };
}

/**
 * Synchronous wrapper. The calling thread waits; a worker drains both pipes
 * and writes stdin so this wait cannot fill a pipe and stall the child.
 */
export function capturePipedChildSync({
  command,
  args = [],
  input = "",
  maxBufferBytes = DEFAULT_MAX_BUFFER_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const sab = new SharedArrayBuffer(4);
  const flag = new Int32Array(sab);
  const { port1, port2 } = new MessageChannel();
  let worker = null;
  try {
    worker = new Worker(new URL("./piped_child_capture_worker.mjs", import.meta.url), {
      workerData: {
        command,
        args,
        input: Buffer.isBuffer(input) ? input : (input == null ? "" : String(input)),
        maxBufferBytes,
        timeoutMs,
        port: port2,
        sab,
      },
      transferList: [port2],
    });
    worker.unref();
    worker.on("error", () => {});
    const woke = Atomics.wait(flag, 0, 0, timeoutMs + 5000);
    // postMessage queues the result before the worker sets the flag.
    // Retry in case the port queue lands a turn after the wake.
    let received = receiveMessageOnPort(port1);
    for (let attempt = 0; !received && Atomics.load(flag, 0) === 1 && attempt < 20; attempt += 1) {
      Atomics.wait(flag, 0, 1, 50);
      received = receiveMessageOnPort(port1);
    }
    if (!received || !received.message) {
      const why = woke === "timed-out" ? "piped child capture timed out" : "piped child capture returned no result";
      return failure(why, "ETIMEDOUT");
    }
    const payload = received.message;
    if (!payload.ok) {
      return failure(payload.error?.message || "piped child capture failed", payload.error?.code || "ERR_PIPED_CHILD");
    }
    return {
      status: payload.status,
      signal: payload.signal,
      stdout: payload.stdout,
      stderr: payload.stderr,
      error: payload.error
        ? Object.assign(new Error(payload.error.message), { code: payload.error.code })
        : null,
    };
  } catch (error) {
    return failure(String(error?.message || error), error?.code || "ERR_PIPED_CHILD");
  } finally {
    try { port1.close(); } catch { /* already closed */ }
    if (worker) worker.terminate();
  }
}
