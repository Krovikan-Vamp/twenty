// Shown to browsers while the container starts. Only its script wakes the
// container, so crawlers and scanners that just fetch pages never do.
export function wakingPage(): Response {
	return new Response(HTML, {
		status: 503,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Retry-After": "20",
			"X-Robots-Tag": "noindex",
			"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
		},
	});
}

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Waking up Twenty</title>
<style>
:root { color-scheme: light dark; --bg: #fff; --fg: #333; --muted: #6f6f6f; --track: #ebebeb; }
@media (prefers-color-scheme: dark) { :root { --bg: #171717; --fg: #ebebeb; --muted: #a0a0a0; --track: #333; } }
body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: var(--bg); color: var(--fg);
  font: 15px/1.5 Inter, system-ui, sans-serif; }
main { width: min(300px, calc(100vw - 48px)); }
h1 { font-size: 18px; font-weight: 600; margin: 0 0 4px; }
p { margin: 0; color: var(--muted); }
.track { height: 4px; border-radius: 2px; background: var(--track); margin: 20px 0 12px; overflow: hidden; }
.bar { height: 100%; width: 100%; border-radius: 2px; background: var(--fg); transform: scaleX(.02); transform-origin: left;
  transition: transform .5s linear; }
button { font: inherit; margin-top: 16px; padding: 6px 14px; border: 1px solid var(--track); border-radius: 4px;
  background: none; color: inherit; cursor: pointer; }
</style>
</head>
<body>
<main>
<h1 id="title">Waking up Twenty</h1>
<p id="detail" role="status">This usually takes about 20 seconds.</p>
<div class="track" aria-hidden="true"><div class="bar" id="bar"></div></div>
<p id="time">&nbsp;</p>
<noscript><p>Turn on JavaScript to open Twenty.</p></noscript>
<button id="retry" hidden>Try again</button>
</main>
<script>
const $ = (id) => document.getElementById(id);
const t0 = Date.now();
let timer;
function tick() {
  const s = (Date.now() - t0) / 1000;
  // Approaches but never reaches the end: we do not know the exact time left.
  $("bar").style.transform = "scaleX(" + (0.02 + 0.93 * (1 - Math.exp(-s / 14))) + ")";
  $("time").textContent = Math.floor(s) + " s";
  if (s > 45) $("detail").textContent = "Taking longer than usual. The first start and upgrades need a few minutes.";
}
async function poll() {
  try {
    const r = await fetch("/__wake", { method: "POST", cache: "no-store" });
    const s = await r.json();
    if (s.ready) { $("bar").style.transform = "scaleX(1)"; location.reload(); return; }
    if (s.error) {
      clearInterval(timer);
      $("title").textContent = "Twenty did not start";
      $("detail").textContent = "Wait half a minute, then try again. The container log has the reason.";
      $("retry").hidden = false;
      return;
    }
  } catch {}
  setTimeout(poll, 1000);
}
$("retry").onclick = () => location.reload();
timer = setInterval(tick, 500); tick(); poll();
</script>
</body>
</html>`;
