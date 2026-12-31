// Requests to a publisher, for a reading that must not press a site that asks it to slow down.

// How long one run will wait in all for a site that asks it to slow down.
const LONGEST_REQUESTED_WAIT_MS = 10 * 60 * 1000;

/** Milliseconds a Retry-After asks for, in seconds or as a date. Null when the answer names none. */
function requestedWait(response, now) {
  const text = String(response.headers.get("retry-after") ?? "").trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  return Number.isNaN(Date.parse(text)) ? null : Math.max(0, Date.parse(text) - now());
}

/** What a 403 holds, read from this answer. Only a challenge or a sign-in is a wall. */
async function forbiddenPage(response) {
  const body = String(await response.text().catch(() => "")).slice(0, 200_000);
  if (/challenge/i.test(response.headers.get("cf-mitigated") || "") || /just a moment\.\.\.|verify you are (?:a )?human|captcha/i.test(body)) return "a challenge page";
  if (/<input[^>]+type=["']?password/i.test(body)) return "a sign-in page";
  return "neither a challenge nor a sign-in page";
}

/**
 * Ask a publisher, one request at a time. A server error or a dropped connection is asked again
 * after each of `waits`, or after the time it names, and never sooner. A 429 is a rate limit, not a
 * refusal: it is asked again once, only when it says how long to wait. A named wait that does not fit
 * what is left of `patienceMs` ends the reading. A site that limits us, or
 * answers with a challenge or a sign-in, is not asked again by this run. The caller keeps its
 * earlier file and date, and the next scheduled reading tries again.
 */
export function publisherAsker({
  ask = fetch,
  waits = [20_000, 60_000],
  patienceMs = LONGEST_REQUESTED_WAIT_MS,
  // determinism-lint: allow clock Retry-After dates are read only while a source is being read
  now = () => Date.now(),
  pause = (ms) => new Promise((done) => setTimeout(done, ms)),
} = {}) {
  const stopped = new Map();
  let patience = patienceMs;
  return async function askPublisher(url, options) {
    const { host } = new URL(url);
    if (stopped.has(host)) throw new Error(`not asked, ${stopped.get(host)}: ${url}`);
    const stop = (reason) => {
      stopped.set(host, reason);
      return new Error(`${reason}: ${url}`);
    };
    let waited = false;
    for (let turn = 0; ;) {
      let response = null;
      let failure = null;
      try {
        response = await ask(url, options);
      } catch (error) {
        failure = error;
      }
      if (response?.ok) return response;
      if (response?.status === 429) {
        const wait = requestedWait(response, now);
        if (waited || wait === null || wait > patience) throw stop("rate limited (429)");
        waited = true;
        patience -= wait;
        await pause(wait);
        continue;
      }
      if (response?.status === 403) {
        const page = await forbiddenPage(response);
        if (page.startsWith("neither")) throw new Error(`403, ${page}: ${url}`);
        throw stop(`403, ${page}`);
      }
      if (response && response.status < 500) throw new Error(`${response.status} ${response.statusText}: ${url}`);
      const failed = failure || new Error(`${response.status} ${response.statusText}: ${url} (after ${turn + 1} attempts)`);
      if (turn >= waits.length) throw failed;
      const named = response ? requestedWait(response, now) : null;
      if (named > patience) throw new Error(`${response.status} ${response.statusText}: ${url} (Retry-After asks ${Math.ceil(named / 1000)}s, longer than this run waits)`);
      patience -= named ?? 0;
      await pause(named ?? waits[turn]);
      turn += 1;
    }
  };
}

/** One run's requests: every reader in the process shares what a site has asked of it. */
export const askPublisher = publisherAsker();
