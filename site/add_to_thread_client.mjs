// Progressive enhancement for 'Add to a thread' on lead and case pages.
//
// Reads the existing session endpoint (same contract used by /following/).
// - Signed out: shows one line explaining threads are private and need a free
//   account, with a sign-in link that returns to the current page.
// - Signed in: loads the reader's threads, offers each thread plus 'New thread',
//   sends ONLY the lead or case address to the account API, and confirms in place.
// - Without JavaScript: the plain <a data-add-to-thread> navigates to the thread
//   page with ?pin=<address>.

const THREAD_BASE_PATH = "/procurement/research/notebook";

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

function isRecognizedSession(payload) {
  return Boolean(
    payload
    && (payload.recognized === true || payload.authenticated === true || Boolean(payload.email) || Boolean(payload.accountId)),
  );
}

function extractThreads(resourcePayload) {
  const notebooks = resourcePayload?.payload?.notebooks
    || resourcePayload?.notebooks
    || resourcePayload?.resource?.payload?.notebooks
    || {};
  return Object.entries(notebooks).map(([id, book]) => ({
    id,
    title: String(book?.title || id),
  }));
}

function buildSignInHref(signinBase, returnUrl) {
  const base = String(signinBase || "/following/");
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}next=${encodeURIComponent(returnUrl)}`;
}

async function checkSession(sessionUrl) {
  try {
    const res = await fetch(sessionUrl, {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return { ok: true, recognized: false };
    const payload = await res.json();
    return { ok: true, recognized: isRecognizedSession(payload) };
  } catch {
    return { ok: false, recognized: false };
  }
}

async function fetchThreads(resourcesUrl) {
  const sep = resourcesUrl.includes("?") ? "&" : "?";
  const res = await fetch(`${resourcesUrl}${sep}kind=research_notebook`, {
    method: "GET",
    credentials: "include",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Could not load threads (${res.status})`);
  return extractThreads(await res.json());
}

async function pinToThread(resourcesUrl, { address, threadId = null, newTitle = null }) {
  // Send only the lead or case address (plus target thread id or new thread title).
  const body = threadId
    ? { kind: "research_notebook", action: "pin_address", threadId, address }
    : { kind: "research_notebook", action: "create_and_pin_address", title: newTitle, address };
  const res = await fetch(resourcesUrl, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Could not save pin (${res.status})`);
  return res.json();
}

function announce(statusEl, message) {
  if (statusEl) statusEl.textContent = message;
}

export function attachAddToThread(root) {
  if (!root || root.dataset.threadPinBound === "1") return;
  root.dataset.threadPinBound = "1";

  const trigger = root.querySelector("[data-add-to-thread]");
  const panel = root.querySelector("[data-thread-pin-panel]");
  const statusEl = root.querySelector("[data-thread-pin-status]");
  if (!trigger || !panel) return;

  const address = root.dataset.pinAddress || "";
  const sessionUrl = root.dataset.sessionUrl || "";
  const resourcesUrl = root.dataset.resourcesUrl || "";
  const signinUrl = root.dataset.signinUrl || "/following/";

  const closePanel = () => {
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  };

  const renderSignedOut = () => {
    const returnUrl = `${window.location.pathname}${window.location.search}`;
    const href = buildSignInHref(signinUrl, returnUrl);
    panel.innerHTML = `<p data-thread-signed-out>Threads are private and need a free account. <a href="${esc(href)}" data-thread-signin-link>Sign in and return to this page</a>.</p>`;
    announce(statusEl, "Threads are private and need a free account.");
  };

  const renderConfirmed = (threadId, title) => {
    const threadHref = `${THREAD_BASE_PATH}/${encodeURIComponent(threadId)}/thread`;
    panel.innerHTML = `<p class="thread-pin-confirm" data-thread-pin-confirmed="1">Added to ${esc(title)}. <a href="${esc(threadHref)}" data-thread-open-link>Open thread</a></p>`;
    announce(statusEl, `Added to ${title}.`);
  };

  const renderChooser = (threads) => {
    const items = threads.length
      ? `<ul class="thread-pin-list" data-thread-chooser-list>${threads.map((t) => `<li><button type="button" class="thread-pin-choice" data-thread-choice="${esc(t.id)}" data-thread-title="${esc(t.title)}"><span>${esc(t.title)}</span><span aria-hidden="true">+</span></button></li>`).join("")}</ul>`
      : "<p>No threads yet. Start one below.</p>";
    panel.innerHTML = `<p><strong>Choose a thread</strong></p>${items}<form class="thread-pin-new" data-thread-new-form><label class="sr-only" for="new-thread-title">New thread title</label><input id="new-thread-title" name="title" type="text" maxlength="80" placeholder="New thread title" required><button type="submit">New thread</button></form>`;

    panel.querySelectorAll("[data-thread-choice]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const threadId = btn.dataset.threadChoice;
        const title = btn.dataset.threadTitle || threadId;
        btn.disabled = true;
        try {
          await pinToThread(resourcesUrl, { address, threadId });
          renderConfirmed(threadId, title);
        } catch {
          panel.insertAdjacentHTML("beforeend", '<p class="thread-pin-error" data-thread-pin-error>Could not add to this thread. Please try again.</p>');
          btn.disabled = false;
        }
      });
    });

    const form = panel.querySelector("[data-thread-new-form]");
    if (form) {
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const input = form.querySelector('input[name="title"]');
        const title = String(input?.value || "").trim();
        if (!title) return;
        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn) submitBtn.disabled = true;
        try {
          const result = await pinToThread(resourcesUrl, { address, newTitle: title });
          const createdId = result?.threadId || result?.id || title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "thread";
          renderConfirmed(createdId, title);
        } catch {
          panel.insertAdjacentHTML("beforeend", '<p class="thread-pin-error" data-thread-pin-error>Could not create thread. Please try again.</p>');
          if (submitBtn) submitBtn.disabled = false;
        }
      });
    }
  };

  trigger.addEventListener("click", async (event) => {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!sessionUrl) return;
    event.preventDefault();
    if (!panel.hidden) {
      closePanel();
      return;
    }
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    panel.innerHTML = "<p>Checking your session…</p>";
    const session = await checkSession(sessionUrl);
    if (!session.recognized) {
      renderSignedOut();
      return;
    }
    if (!resourcesUrl) {
      window.location.assign(trigger.href);
      return;
    }
    try {
      const threads = await fetchThreads(resourcesUrl);
      renderChooser(threads);
    } catch {
      renderSignedOut();
    }
  });

  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) {
      closePanel();
      trigger.focus();
    }
  });
}

if (typeof document !== "undefined") {
  document.querySelectorAll("[data-thread-pin-root]").forEach((root) => attachAddToThread(root));
}
