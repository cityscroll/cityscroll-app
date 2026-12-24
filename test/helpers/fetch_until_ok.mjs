// A page that was just deployed can answer 404 for a few seconds while the edge catches up: the
// procurement canary saw 404 a third of a second after the host smoke turned green, and 200 on a
// rerun. fetchUntilOk re-fetches with bounded backoff until the status is 200 or the delays run out,
// and returns the last response, so the caller's own 200 assertion still decides. It never turns a
// failure into a pass. The first status and the attempt count are logged, so a slow edge is visible.

export const PAGE_RETRY_DELAYS_MS = Object.freeze([2_000, 4_000, 8_000, 16_000, 30_000]); // ~60 s, 6 fetches

export async function fetchUntilOk(url, init, {
  fetchImpl = fetch,
  delaysMs = PAGE_RETRY_DELAYS_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (line) => console.log(line),
} = {}) {
  let response = await fetchImpl(url, init);
  const first = response.status;
  let attempts = 1;
  for (const delay of delaysMs) {
    if (response.status === 200) break;
    await sleep(delay);
    response = await fetchImpl(url, init);
    attempts += 1;
  }
  log(`page fetch ${url}: first status ${first}, final status ${response.status} after ${attempts} attempt(s)`);
  return response;
}
