import { escapeHtml } from './webview-utils';

export function buildGoGraphHtml(
  script: string,
  style: string,
  cspSource: string,
  nonce: string,
): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${escapeHtml(nonce)}'; style-src ${escapeHtml(cspSource)} 'unsafe-inline'; img-src data:;">
<title>Go Dependency Graph</title><link rel="stylesheet" href="${escapeHtml(style)}"></head>
<body>
<header><div><h1>Go Dependency Graph</h1><p id="summary" role="status">Loading dependencies…</p></div>
<div class="toolbar"><button id="updates-only" aria-pressed="false" disabled>Has updates</button><button id="security-scan" title="Run a security scan for this workspace">Security scan</button><button id="expand-all" disabled>Expand all</button><button id="fit" disabled>Fit</button><button id="reset" disabled>Reset</button><button id="refresh">Refresh</button></div></header>
<div id="diagnostics" role="status" hidden></div>
<main><section class="network" aria-label="Dependency network">
<div id="graph" aria-label="Interactive dependency graph. Use module search for keyboard navigation."></div>
<div id="empty" hidden>No dependencies declared.</div>
<div class="legend" aria-label="Module types"><span class="main">Main module</span><span class="direct">Direct</span><span class="indirect">Indirect</span><span class="update">Update available</span></div>
<p class="hint">Drag nodes · Scroll to zoom · Drag background to pan · Click to expand</p>
</section><aside aria-label="Module explorer">
<label for="search">Find a module</label><input id="search" type="search" placeholder="Module path or version" autocomplete="off" disabled>
<p id="search-count" role="status"></p><div id="results" aria-label="Module search results"></div>
<section id="details" aria-label="Selected module"><h2>Select a module</h2><p>Select a node or search result to inspect and expand its dependencies.</p></section>
</aside></main><script nonce="${escapeHtml(nonce)}" src="${escapeHtml(script)}"></script></body></html>`;
}
