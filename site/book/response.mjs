export const OCULUS_REDIRECT_TARGET = "https://cityscroll.org/wincitywork/live#discover";

export const BOOK_TOPICS = Object.freeze({
  introduce: {
    label: "Introduce an NYC nonprofit or small business",
    category: "general",
  },
  pilot: {
    label: "Pilot WinCityWork with our organization",
    category: "beta",
  },
  question: {
    label: "15-minute question or feedback on WinCityWork",
    category: "general",
  },
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function oculusRedirectResponse() {
  return new Response(null, {
    status: 302,
    headers: {
      Location: OCULUS_REDIRECT_TARGET,
      "Cache-Control": "no-store",
    },
  });
}

export function validateBookForm({ topicKey = "introduce", name = "", email = "", org = "", when = "", note = "" } = {}) {
  if (!Object.prototype.hasOwnProperty.call(BOOK_TOPICS, topicKey)) {
    return { ok: false, error: "Choose what you would like to talk about." };
  }
  const cleanName = String(name).trim();
  const cleanEmail = String(email).trim().toLowerCase();
  if (!cleanName) {
    return { ok: false, error: "Please enter your name so we know who we are writing back to." };
  }
  if (!cleanEmail || !EMAIL_RE.test(cleanEmail)) {
    return { ok: false, error: "Please enter a valid email address so we can send a calendar invite." };
  }
  return {
    ok: true,
    value: {
      topicKey,
      name: cleanName.slice(0, 120),
      email: cleanEmail.slice(0, 200),
      org: String(org).trim().slice(0, 160),
      when: String(when).trim().slice(0, 200),
      note: String(note).trim().slice(0, 1000),
    },
  };
}

export function buildBookPayload(input) {
  const checked = validateBookForm(input);
  if (!checked.ok) return checked;
  const { topicKey, name, email, org, when, note } = checked.value;
  const topic = BOOK_TOPICS[topicKey];
  const lines = [
    `[WinCityWork /book] ${topic.label}`,
    `Name: ${name}`,
    `Organization / trade: ${org || "(not specified)"}`,
    `Preferred windows (ET): ${when || "(flexible)"}`,
  ];
  if (note) lines.push(`Notes: ${note}`);
  const message = lines.join("\n").slice(0, 1950);
  return {
    ok: true,
    payload: {
      category: topic.category,
      message,
      email,
    },
  };
}

export function buildBookMailto({ topicKey = "introduce", name = "", org = "", when = "", note = "" } = {}) {
  const topic = BOOK_TOPICS[topicKey] || BOOK_TOPICS.introduce;
  const cleanName = String(name).trim();
  const subject = `[WinCityWork /book] ${topic.label}${cleanName ? ` — ${cleanName}` : ""}`;
  const body = [
    `Name: ${cleanName || ""}`,
    `Organization / trade: ${String(org).trim() || ""}`,
    `Topic: ${topic.label}`,
    `Preferred days/times (ET): ${String(when).trim() || ""}`,
    `Notes: ${String(note).trim() || ""}`,
  ].join("\n");
  return `mailto:team@cityscroll.org?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

export const BOOK_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Request 15 minutes with the CityScroll and WinCityWork team to introduce an NYC organization, pilot WinCityWork, or ask a question.">
  <link rel="canonical" href="https://cityscroll.org/book">
  <title>Talk with the CityScroll team · WinCityWork</title>
  <link rel="stylesheet" href="/brand.css">
  <link rel="stylesheet" href="/start/preview.css">
  <style>
    .book-main { max-width: 720px; margin: auto; padding: clamp(1.25rem, 5vw, 3.25rem) clamp(1rem, 4vw, 2rem) 4rem; }
    .book-main h1 { font: 700 clamp(2rem, 6vw, 3rem)/1.08 var(--font-display); letter-spacing: -.035em; margin: .2rem 0 .6rem; }
    .book-lead { font-size: 1.04rem; margin: 0 0 1.4rem; max-width: 60ch; }
    .book-card { border: 1px solid var(--start-edge); border-radius: .75rem; background: var(--color-surface); padding: clamp(1.1rem, 3.5vw, 1.75rem); }
    .book-field { margin: 0 0 1rem; }
    .book-field label, .book-fieldset legend { display: block; font: 700 .9rem/1.35 var(--font-interface); margin: 0 0 .35rem; }
    .book-fieldset { border: 0; padding: 0; margin: 0 0 1.15rem; }
    .book-topics { display: grid; gap: .5rem; }
    .book-topic { display: flex; align-items: flex-start; gap: .6rem; border: 1px solid var(--start-edge); border-radius: .5rem; padding: .65rem .8rem; cursor: pointer; background: var(--color-canvas); min-height: 44px; }
    .book-topic:has(input:checked) { border-color: var(--color-brand); box-shadow: inset 0 0 0 1px var(--color-brand); background: var(--color-surface); }
    .book-topic input { margin: .25rem 0 0; width: 1.05rem; height: 1.05rem; flex: 0 0 auto; }
    .book-topic span { font-size: .95rem; line-height: 1.4; }
    .book-input, .book-textarea { box-sizing: border-box; width: 100%; font: inherit; padding: .6rem .75rem; min-height: 44px; border: 1px solid var(--start-edge); border-radius: .45rem; background: var(--color-surface); color: var(--start-ink); }
    .book-textarea { min-height: 5.5rem; resize: vertical; }
    .book-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem 1.1rem; margin-top: 1.2rem; }
    .book-status { margin: 1rem 0 0; padding: .75rem .9rem; border-radius: .5rem; font-size: .95rem; display: none; }
    .book-status[data-state="ok"] { display: block; border: 1px solid #1e6b43; background: #e8f4ee; color: #12472b; }
    .book-status[data-state="error"] { display: block; border: 1px solid #8f2424; background: #fbeaea; color: #6e1717; }
    .book-status[data-state="sending"] { display: block; border: 1px solid var(--start-edge); background: var(--color-canvas); color: var(--start-ink); }
    .book-foot { margin-top: 1.5rem; padding-top: 1rem; border-top: 1px solid var(--start-edge); font-size: .92rem; }
    .book-req { color: #8f2424; font-weight: 700; }
  </style>
</head>
<body class="start-page">
  <nav id="cityscroll-start-nav" aria-label="CityScroll">
    <a href="/">Homepage</a>
    <a href="/wincitywork/live#discover">WinCityWork</a>
    <a href="/browse/">CityScroll Data Hub</a>
    <a href="/about.html">About</a>
    <a href="/book" aria-current="page">Book 15 min</a>
  </nav>
  <main class="book-main" id="content">
    <p class="start-eyebrow">WinCityWork by CityScroll</p>
    <h1>Talk with our team (15 minutes)</h1>
    <p class="book-lead">Tell us what you want to cover and a couple of times that work for you. We will reply with a calendar invite — or write directly to <a href="mailto:team@cityscroll.org">team@cityscroll.org</a>.</p>

    <form class="book-card" id="book-form" novalidate>
      <fieldset class="book-fieldset">
        <legend>What brings you here?</legend>
        <div class="book-topics">
          <label class="book-topic">
            <input type="radio" name="topic" value="introduce" checked>
            <span><strong>Introduce us</strong> — connect an NYC nonprofit or small business that wants city work.</span>
          </label>
          <label class="book-topic">
            <input type="radio" name="topic" value="pilot">
            <span><strong>Pilot with us</strong> — test WinCityWork on real NYC contract notices over the next few months.</span>
          </label>
          <label class="book-topic">
            <input type="radio" name="topic" value="question">
            <span><strong>Quick question or feedback</strong> — 15-minute chat with the CityScroll team.</span>
          </label>
        </div>
      </fieldset>

      <div class="book-field">
        <label for="book-name">Your name <span class="book-req" aria-hidden="true">*</span></label>
        <input class="book-input" id="book-name" name="name" type="text" autocomplete="name" maxlength="120" required>
      </div>

      <div class="book-field">
        <label for="book-email">Your email <span class="book-req" aria-hidden="true">*</span></label>
        <input class="book-input" id="book-email" name="email" type="email" autocomplete="email" maxlength="200" required placeholder="example@example.com">
      </div>

      <div class="book-field">
        <label for="book-org">Organization or trade (optional)</label>
        <input class="book-input" id="book-org" name="org" type="text" autocomplete="organization" maxlength="160" placeholder="Small business, nonprofit, agency, or role">
      </div>

      <div class="book-field">
        <label for="book-when">Two days and times that usually work (ET, optional)</label>
        <input class="book-input" id="book-when" name="when" type="text" maxlength="200" placeholder="e.g., Tue or Thu afternoons, or Fri morning">
      </div>

      <div class="book-field">
        <label for="book-note">Anything specific you want to look at? (optional)</label>
        <textarea class="book-textarea" id="book-note" name="note" maxlength="1000" placeholder="Optional — e.g., type of city work, a solicitation, or an introduction"></textarea>
      </div>

      <div class="book-actions">
        <button class="start-button" id="book-submit" type="submit">Request 15 minutes →</button>
        <a id="book-mailto" href="mailto:team@cityscroll.org?subject=%5BWinCityWork%20%2Fbook%5D%20Introduce%20an%20NYC%20nonprofit%20or%20small%20business">Open prefilled email instead</a>
      </div>

      <div class="book-status" id="book-status" role="status" aria-live="polite"></div>
    </form>

    <p class="book-foot">Free and independent — not part of NYC government. Want to try live NYC contract search first? <a href="/wincitywork/live#discover">Open WinCityWork →</a></p>
  </main>

  <script type="module">
    const API = window.CROL_API_ORIGIN || "https://api.cityscroll.org";
    const API_FALLBACK = window.CROL_API_FALLBACK_ORIGIN || "https://cityscroll-worker.crol-worker.workers.dev";
    const TOPICS = {
      introduce: { label: "Introduce an NYC nonprofit or small business", category: "general" },
      pilot: { label: "Pilot WinCityWork with our organization", category: "beta" },
      question: { label: "15-minute question or feedback on WinCityWork", category: "general" },
    };
    const EMAIL_RE = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/;
    const form = document.getElementById("book-form");
    const status = document.getElementById("book-status");
    const submitBtn = document.getElementById("book-submit");
    const mailtoLink = document.getElementById("book-mailto");

    function values() {
      const topicKey = form.querySelector('input[name="topic"]:checked')?.value || "introduce";
      return {
        topicKey,
        name: document.getElementById("book-name").value.trim(),
        email: document.getElementById("book-email").value.trim().toLowerCase(),
        org: document.getElementById("book-org").value.trim(),
        when: document.getElementById("book-when").value.trim(),
        note: document.getElementById("book-note").value.trim(),
      };
    }

    function updateMailto() {
      const v = values();
      const topic = TOPICS[v.topicKey] || TOPICS.introduce;
      const subject = "[WinCityWork /book] " + topic.label + (v.name ? " — " + v.name : "");
      const body = [
        "Name: " + v.name,
        "Organization / trade: " + v.org,
        "Topic: " + topic.label,
        "Preferred days/times (ET): " + v.when,
        "Notes: " + v.note,
      ].join("\\n");
      mailtoLink.href = "mailto:team@cityscroll.org?subject=" + encodeURIComponent(subject) + "&body=" + encodeURIComponent(body);
    }

    async function workerFetch(path, opts) {
      try { return await fetch(API + path, opts); }
      catch { return fetch(API_FALLBACK + path, opts); }
    }

    function setStatus(state, text) {
      status.dataset.state = state;
      status.textContent = text;
    }

    form.addEventListener("input", updateMailto);
    form.addEventListener("change", updateMailto);
    updateMailto();

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const v = values();
      if (!v.name) {
        setStatus("error", "Please enter your name so we know who we are writing back to.");
        document.getElementById("book-name").focus();
        return;
      }
      if (!v.email || !EMAIL_RE.test(v.email)) {
        setStatus("error", "Please enter a valid email address so we can send a calendar invite.");
        document.getElementById("book-email").focus();
        return;
      }
      const topic = TOPICS[v.topicKey] || TOPICS.introduce;
      const lines = [
        "[WinCityWork /book] " + topic.label,
        "Name: " + v.name,
        "Organization / trade: " + (v.org || "(not specified)"),
        "Preferred windows (ET): " + (v.when || "(flexible)"),
      ];
      if (v.note) lines.push("Notes: " + v.note);

      submitBtn.disabled = true;
      setStatus("sending", "Sending your request…");
      try {
        const res = await workerFetch("/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            category: topic.category,
            message: lines.join("\\n").slice(0, 1950),
            email: v.email,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) {
          setStatus("ok", "Received! We will reply to " + v.email + " with a calendar invite. You can also write anytime to team@cityscroll.org.");
          form.reset();
          updateMailto();
        } else {
          setStatus("error", "Could not send automatically right now. Please click “Open prefilled email instead” or write to team@cityscroll.org.");
        }
      } catch {
        setStatus("error", "Could not reach the server. Please click “Open prefilled email instead” or write to team@cityscroll.org.");
      } finally {
        submitBtn.disabled = false;
      }
    });
  </script>
</body>
</html>
`;

export function handleBookPage(request) {
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300, must-revalidate",
    "X-Content-Type-Options": "nosniff",
  };
  return new Response(request.method === "HEAD" ? null : BOOK_PAGE_HTML, {
    status: 200,
    headers,
  });
}
