import { countdownSnippet } from './proxy'

// Brief page shown only for redirect links, since an instant 302 has no
// document to overlay the countdown badge onto. Near-instant auto-redirect
// (default 300ms) with just the small corner badge — no "click to continue"
// block, no button. File links skip this entirely and serve directly; proxy
// links get the same badge injected into the target's own HTML (see
// proxy.ts) rather than a page of their own.

export function redirectBadgePage(opts: {
  label: string | null
  expiresAt: number
  redirectUrl: string
  delayMs?: number
}): string {
  const { label, expiresAt, redirectUrl, delayMs = 300 } = opts

  // Defense-in-depth: index.ts already validates scheme (http/https only)
  // and stores the normalized/percent-encoded URL.href rather than the raw
  // input, so redirectUrl shouldn't be able to contain a literal " or < by
  // the time it gets here — but this is an HTML-attribute context, so
  // escape it anyway rather than trust that invariant holds forever.
  const safeUrl = redirectUrl.replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch] as string))

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="${Math.max(1, Math.ceil(delayMs / 1000))};url=${safeUrl}">
<title>LookLinks</title>
<link rel="icon" href="/_looklinks-logo.png">
<style>body { margin: 0; background: #0f1115; }</style>
</head>
<body>
${countdownSnippet(expiresAt, label)}
<script>
  setTimeout(function() { window.location.replace(${JSON.stringify(redirectUrl)}); }, ${delayMs});
</script>
</body>
</html>`
}
