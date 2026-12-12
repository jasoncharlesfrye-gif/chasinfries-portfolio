// Fetches the HTML of a single public product page so the browser can analyze it
// (browsers can't fetch other sites directly because of CORS).
//
// Guard rails: same-origin callers only, http/https on standard ports, public
// hostnames only (no IP literals / localhost / internal TLDs), redirects are
// re-validated at every hop, HTML only, size and time capped. It identifies itself
// honestly and does not try to evade bot protection: if a site blocks it, the
// caller gets a clear "blocked" status and the UI falls back to pasted page source.

const ALLOWED_ORIGINS = new Set([
  'https://chasinfries.com',
  'https://www.chasinfries.com',
]);
const MAX_BYTES = 1_500_000;
const MAX_REDIRECTS = 4;
const TIMEOUT_MS = 9000;
const UA = 'ChasinFriesPDPAudit/1.0 (+https://chasinfries.com/catalog-audit; single user-requested page fetch)';

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

function validateTarget(raw) {
  let u;
  try { u = new URL(raw); } catch { return { error: 'That does not look like a valid URL.' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'Only http and https links are supported.' };
  if (u.username || u.password) return { error: 'Links with embedded credentials are not supported.' };
  if (u.port && u.port !== '80' && u.port !== '443') return { error: 'Only standard web ports are supported.' };
  const h = u.hostname.toLowerCase();
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':') || h.startsWith('[');
  if (isIp) return { error: 'Please use a normal web address, not an IP address.' };
  if (!h.includes('.') || h === 'localhost' || /\.(local|localhost|internal|lan|home|corp|test|invalid)$/.test(h)) {
    return { error: 'Only public websites are supported.' };
  }
  return { url: u };
}

async function readCapped(res) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      chunks.push(value.slice(0, value.length - (total - MAX_BYTES)));
      truncated = true;
      try { await reader.cancel(); } catch { /* ignore */ }
      break;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.length; }
  return { text: new TextDecoder('utf-8').decode(buf), truncated };
}

export async function onRequestPost({ request }) {
  const origin = request.headers.get('Origin');
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return json({ ok: false, reason: 'forbidden', message: 'This endpoint only works from chasinfries.com.' }, 403);

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, reason: 'bad_request', message: 'Invalid request.' }, 400); }
  const first = validateTarget(String(body && body.url ? body.url : '').trim());
  if (first.error) return json({ ok: false, reason: 'invalid_url', message: first.error }, 400);

  let current = first.url;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: ctrl.signal,
        headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
      });

      if (res.status >= 300 && res.status < 400 && res.headers.get('Location')) {
        const next = validateTarget(new URL(res.headers.get('Location'), current).toString());
        if (next.error) return json({ ok: false, reason: 'invalid_redirect', message: 'The page redirected somewhere we cannot fetch.' }, 400);
        current = next.url;
        continue;
      }

      if (res.status === 404 || res.status === 410) return json({ ok: false, reason: 'not_found', status: res.status, message: 'The page was not found (404). Check the link.' });
      if (res.status === 401 || res.status === 403 || res.status === 429 || res.status === 503) {
        return json({ ok: false, reason: 'blocked', status: res.status, message: `The site declined an automated request (HTTP ${res.status}). Many retailers do this.` });
      }
      if (!res.ok) return json({ ok: false, reason: 'http_error', status: res.status, message: `The site returned HTTP ${res.status}.` });

      const type = (res.headers.get('Content-Type') || '').toLowerCase();
      if (!type.includes('text/html') && !type.includes('application/xhtml')) {
        return json({ ok: false, reason: 'not_html', message: 'That link is not a web page (HTML).' });
      }

      const { text, truncated } = await readCapped(res);
      return json({ ok: true, finalUrl: current.toString(), status: res.status, truncated, html: text });
    }
    return json({ ok: false, reason: 'too_many_redirects', message: 'The page redirected too many times.' });
  } catch (err) {
    const timedOut = err && err.name === 'AbortError';
    return json({ ok: false, reason: timedOut ? 'timeout' : 'fetch_failed', message: timedOut ? 'The site took too long to respond.' : 'Could not reach that site.' });
  } finally {
    clearTimeout(timer);
  }
}

// Same-origin only: no CORS headers are sent, so other origins cannot read responses.
export async function onRequestOptions() {
  return new Response(null, { status: 204 });
}
