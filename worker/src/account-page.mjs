// The common CityScroll account sign-in shell, served by the engine at
// https://cityscroll.org/account and /account/confirm. Civic and procurement
// sign-in buttons both open this same shell; it posts to the canonical
// api.cityscroll.org issuer, so the browser Origin stays https://cityscroll.org.
//
// The confirmation shell reads the one-use token from the URL fragment into
// memory, immediately clears it from the address bar (replaceState), and only
// sends it on an explicit Continue click — never on load, so an email scanner's
// GET cannot consume the link. No analytics, no referrer.
//
// Inert until CITYSCROLL_ACCOUNTS_ENABLED is "true": otherwise it 404s.

import { accountsEnabled } from "./account.mjs";
import { renderCivicDocumentAssets, renderCivicDocumentMast, renderNodeFooter } from "../../site/civic_document_chrome.mjs";
import { externalOriginReturnLink, isSafeSameOriginPath, resolveProcurementBridge } from "../../site/external_bridge.mjs";

const AUTH_BASE = "https://api.cityscroll.org/account/v1";
const RETURN_STORAGE_KEY = "cityscroll.account.return_to";

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function safeReturnTo(req) {
  try {
    const raw = new URL(req.url).searchParams.get("return_to") || "";
    if (!isSafeSameOriginPath(raw)) return null;
    const trimmed = raw.trim();
    if (trimmed === "/account" || trimmed.startsWith("/account/") || trimmed.startsWith("/account?")) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function nonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pageResponse(html, scriptNonce) {
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": [
        "default-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "img-src 'self' data:",
        "style-src 'unsafe-inline' https://cityscroll.org https://fonts.googleapis.com",
        "font-src https://fonts.gstatic.com",
        // Turnstile loads its script and renders its challenge in an iframe from
        // challenges.cloudflare.com, and the widget posts back to the same origin.
        // These are exactly the origins the civic signup surface already allows
        // (see worker/src/following.mjs); no new third-party origin is introduced.
        `script-src 'nonce-${scriptNonce}' https://challenges.cloudflare.com`,
        "connect-src https://api.cityscroll.org https://challenges.cloudflare.com",
        "frame-src https://challenges.cloudflare.com",
      ].join("; "),
    },
  });
}

// The header, footer, type and colours come from the site's own stylesheets,
// named by absolute address because this page can be served on another host.
// Only the form's layout is local, and it uses the shared tokens throughout.
const SITE_ORIGIN = "https://cityscroll.org";

const SHELL_STYLE = `
  .account-document{padding-block:var(--space-6)}
  .account-document h1{margin:0;font-size:clamp(1.6rem,4vw,2.35rem);line-height:1.1}
  .account-document>*{max-width:34rem}
  .card{box-sizing:border-box;border:1px solid var(--color-border);border-radius:var(--radius-md);background:var(--color-surface);padding:var(--space-5);margin-top:var(--space-4)}
  .card label{display:block;font-weight:600;margin-bottom:var(--space-2)}
  .card input[type=email]{width:100%;box-sizing:border-box;min-height:46px;padding:var(--space-2) var(--space-3);border:1px solid var(--color-border-strong);border-radius:var(--radius-sm);background:var(--color-surface);color:var(--color-text)}
  .card button,.return-cta{box-sizing:border-box;min-height:46px;margin-top:var(--space-4);padding:var(--space-2) var(--space-4);border:1px solid var(--color-action);border-radius:var(--radius-sm);background:var(--color-action);color:var(--color-surface);font-weight:600;cursor:pointer}
  .card button:hover,.return-cta:hover{border-color:var(--color-action-hover);background:var(--color-action-hover)}
  .account-document :is(a,button,input):focus-visible{outline:2px solid var(--color-action);outline-offset:2px}
  .muted{color:var(--color-text-muted)}
  .status{margin-top:var(--space-4);font-weight:600}
  .return-link{display:inline-flex;align-items:center;min-height:44px;font-weight:600;text-decoration:none}
  .return-link:hover{text-decoration:underline}
  .return-cta{display:inline-flex;align-items:center;text-decoration:none}
  .return-cta[hidden]{display:none}
`;

function shellHead(title) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>${title}</title>${renderCivicDocumentAssets(`${SITE_ORIGIN}/`)}<style>${SHELL_STYLE}</style></head>
<body><a class="skip" href="#main">Skip to content</a>${renderCivicDocumentMast({ siteBase: SITE_ORIGIN })}
<main id="main" class="node-document account-document">`;
}

const SHELL_FOOT = `</main>${renderNodeFooter({ siteBase: SITE_ORIGIN })}`;

function signInShell(scriptNonce, { returnLink = null, bridgeLabel = "" } = {}) {
  const scopeSentence = bridgeLabel
    ? `The same account works across CityScroll and ${esc(bridgeLabel)}.`
    : "The same account works across CityScroll services.";
  const returnMarkup = returnLink
    ? `<p><a class="return-link" id="return-top" href="${esc(returnLink.href)}">${esc(returnLink.label)}</a></p>`
    : "";
  const returnJson = JSON.stringify(returnLink?.href || "");
  return `${shellHead("Sign in to CityScroll")}${returnMarkup}<h1>Sign in to CityScroll</h1>
<p class="muted">One CityScroll account, by email. ${scopeSentence} We send a one-time sign-in link; there is no password, and this does not sign you up for any email updates.</p>
<div class="card">
  <label for="email">Email address</label>
  <input id="email" type="email" autocomplete="email" inputmode="email" placeholder="Your email address">
  <div id="account-bot-check"></div>
  <button id="continue" type="button">Continue</button>
  <p id="status" class="status" role="status" aria-live="polite"></p>
</div>
${SHELL_FOOT}
<script nonce="${scriptNonce}">
  (function(){
    var RETURN_TO=${returnJson};
    if(RETURN_TO){try{sessionStorage.setItem('${RETURN_STORAGE_KEY}',RETURN_TO);}catch(e){}}
    // Mirrors the civic signup bot-check (site/signup_turnstile.mjs): one fresh
    // proof per request, from the same managed Turnstile widget, with the same
    // "signup" action the account login endpoint verifies server-side. The
    // Worker still validates every token, so this never weakens the check.
    var SITEKEY='0x4AAAAAADtj-Mskk_RnVd5K';
    var btn=document.getElementById('continue'),status=document.getElementById('status'),
        email=document.getElementById('email'),holder=document.getElementById('account-bot-check');
    var scriptPromise;
    // Browsers expose element ids as window properties. The holder must not be
    // named "turnstile", and a truthy window.turnstile is not the API unless
    // it can render: otherwise the loader treats the holder div as the widget
    // and never requests the challenge script.
    function turnstileApi(){
      var api=window.turnstile;
      return api&&typeof api.render==='function'?api:null;
    }
    function loadTurnstile(){
      var api=turnstileApi();
      if(api)return Promise.resolve(api);
      if(!scriptPromise){
        scriptPromise=new Promise(function(resolve,reject){
          var s=document.createElement('script');
          s.src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
          s.async=true;
          s.onload=function(){var ready=turnstileApi();ready?resolve(ready):reject(new Error('bot-check-unavailable'));};
          s.onerror=function(){reject(new Error('bot-check-unavailable'));};
          document.head.appendChild(s);
        }).catch(function(e){scriptPromise=null;throw e;});
      }
      return scriptPromise;
    }
    function freshToken(){
      return loadTurnstile().then(function(turnstile){
        return new Promise(function(resolve,reject){
          var widget,finished=false;
          var timer=setTimeout(function(){finish(new Error('bot-check-timeout'));},120000);
          function finish(r){if(finished)return;finished=true;clearTimeout(timer);if(widget!=null)turnstile.remove(widget);if(r instanceof Error)reject(r);else resolve(r);}
          try{
            widget=turnstile.render(holder,{sitekey:SITEKEY,action:'signup',appearance:'interaction-only',execution:'execute',
              callback:function(t){finish(t);},
              'error-callback':function(){finish(new Error('bot-check'));},
              'expired-callback':function(){finish(new Error('bot-check-expired'));},
              'timeout-callback':function(){finish(new Error('bot-check-timeout'));}});
            turnstile.execute(widget);
          }catch(e){finish(new Error('bot-check-unavailable'));}
        });
      });
    }
    btn.addEventListener('click',function(){
      var value=(email.value||'').trim();
      if(!value||value.indexOf('@')<0){status.textContent='Enter a complete email address.';return;}
      btn.disabled=true;status.textContent='Checking your browser…';
      freshToken().then(function(token){
        status.textContent='Sending your sign-in link…';
        return fetch('${AUTH_BASE}/login',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({email:value,operationId:(crypto.randomUUID?crypto.randomUUID():String(Date.now())),turnstileToken:token})});
      }).then(function(){status.textContent='If that address can sign in, we just sent a link. Open it in this browser to continue.';})
      .catch(function(){btn.disabled=false;status.textContent='Could not verify your browser or send a link right now. Please try again shortly.';});
    });
  })();
</script>
</body></html>`;
}

function confirmShell(scriptNonce, { returnLink = null, bridge = null } = {}) {
  const initialHref = JSON.stringify(returnLink?.href || "");
  const initialLabel = JSON.stringify(returnLink?.label || "");
  const bridgeBase = JSON.stringify((bridge?.basePath || "").replace(/\/+$/, ""));
  const bridgeReturnLabel = JSON.stringify(bridge?.returnLabel || "");
  return `${shellHead("Finish signing in")}<h1>Finish signing in</h1>
<div class="card">
  <p class="muted">For your security, finishing sign-in is an explicit step. Open this link in the same browser where you started.</p>
  <button id="continue" type="button">Continue to CityScroll</button>
  <p id="status" class="status" role="status" aria-live="polite"></p>
  <p><a id="return-cta" class="return-cta" href="/" hidden>Return to CityScroll</a></p>
  <p id="recover" class="muted" hidden><a href="/account">Request a new sign-in link</a></p>
</div>
${SHELL_FOOT}
<script nonce="${scriptNonce}">
  (function(){
    var token='';var h=window.location.hash||'';
    if(h.indexOf('token=')>=0){try{token=decodeURIComponent(h.split('token=')[1].split('&')[0]);}catch(e){token='';}}
    // Clear the one-use token from the address bar immediately; keep it only in memory.
    try{history.replaceState(null,'',window.location.pathname);}catch(e){}
    var btn=document.getElementById('continue'),status=document.getElementById('status'),recover=document.getElementById('recover'),returnCta=document.getElementById('return-cta');
    var bridgeBase=${bridgeBase},bridgeReturnLabel=${bridgeReturnLabel};
    function resolveReturn(){
      var href=${initialHref},label=${initialLabel};
      if(!href){
        try{
          var saved=sessionStorage.getItem('${RETURN_STORAGE_KEY}')||'';
          if(/^\\/(?!\\/)[^\\u0000-\\u001f\\s<>"]+$/.test(saved)&&saved.indexOf('/account')!==0){href=saved;}
        }catch(e){}
      }
      if(!href)return{href:'/',label:'Return to CityScroll'};
      if(!label){
        if(bridgeBase&&(href===bridgeBase||href.indexOf(bridgeBase+'/')===0)){label=bridgeReturnLabel||'Return';}
        else{label='Return where you left off';}
      }
      return{href:href,label:label};
    }
    if(!token){status.textContent='This sign-in link is missing or already used.';recover.hidden=false;btn.disabled=true;return;}
    btn.addEventListener('click',function(){
      btn.disabled=true;status.textContent='Signing you in…';
      fetch('${AUTH_BASE}/confirm',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:token})})
        .then(function(r){if(r.ok)return r.json();throw new Error('failed');})
        .then(function(){
          token='';
          var dest=resolveReturn();
          try{sessionStorage.removeItem('${RETURN_STORAGE_KEY}');}catch(e){}
          status.textContent='You are signed in.';
          returnCta.setAttribute('href',dest.href);
          returnCta.textContent=dest.label;
          returnCta.hidden=false;
        })
        .catch(function(){token='';status.textContent='That link is expired or already used.';recover.hidden=false;});
    });
  })();
</script>
</body></html>`;
}

export function handleAccountPage(req, env, pathname) {
  if (!accountsEnabled(env)) {
    return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
  }
  const scriptNonce = nonce();
  const bridge = resolveProcurementBridge({ env });
  const returnTo = safeReturnTo(req);
  const returnLink = returnTo ? externalOriginReturnLink(returnTo, { env }) : null;
  if (pathname === "/account" || pathname === "/account/") {
    return pageResponse(signInShell(scriptNonce, { returnLink, bridgeLabel: bridge?.label || "" }), scriptNonce);
  }
  if (pathname === "/account/confirm") {
    return pageResponse(confirmShell(scriptNonce, { returnLink, bridge }), scriptNonce);
  }
  return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
}
