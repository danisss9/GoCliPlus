/// <reference lib="dom" />
import cytoscape = require('cytoscape');
import { GoDependencyGraphIndex } from './go-graph-view-model';
import type { GoDependencyGraph, GoDependencyNode } from './go-graph';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const vscode = acquireVsCodeApi();

const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const summary = element('summary');
const search = element<HTMLInputElement>('search');
const details = element('details');
const results = element('results');
const diagnostics = element('diagnostics');

let index: GoDependencyGraphIndex | undefined;
let selected: string | undefined;
let expanded = new Set<string>();
let cy: cytoscape.Core | undefined;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let updatesOnly = false;

function color(variable: string, fallback: string): string {
  return getComputedStyle(document.body).getPropertyValue(variable).trim() || fallback;
}

function nodeColor(node: GoDependencyNode): string {
  if (node.isMain) {
    return color('--vscode-charts-yellow', '#e2c08d');
  }
  if (node.hasUpdate) {
    return color('--vscode-charts-green', '#89d185');
  }
  if (node.isDirect) {
    return color('--vscode-charts-blue', '#3794ff');
  }
  return color('--vscode-charts-gray', '#888888');
}

function graphStyles(): cytoscape.StylesheetJson {
  return [
    {
      selector: 'node',
      style: {
        label: 'data(label)',
        'background-color': 'data(color)',
        color: color('--vscode-foreground', '#cccccc'),
        'font-size': 10,
        'text-wrap': 'wrap',
        'text-max-width': '140px',
        'text-valign': 'bottom',
        'text-margin-y': 6,
        width: 22,
        height: 22,
        'border-width': 2,
        'border-color': 'data(color)',
      },
    },
    {
      selector: 'node.root',
      style: { shape: 'round-rectangle', width: 40, height: 30, 'border-width': 3 },
    },
    {
      selector: 'node.expanded',
      style: {
        'border-width': 4,
        'border-color': color('--vscode-foreground', '#cccccc'),
      },
    },
    {
      selector: 'node:selected',
      style: {
        'overlay-opacity': 0.2,
        'overlay-color': color('--vscode-focusBorder', '#007fd4'),
        'overlay-padding': 8,
      },
    },
    {
      selector: 'edge',
      style: {
        width: 1.2,
        'curve-style': 'bezier',
        'target-arrow-shape': 'triangle',
        'line-color': 'data(color)',
        'target-arrow-color': 'data(color)',
        opacity: 0.5,
      },
    },
  ];
}

function shortName(path: string): string {
  const parts = path.split('/');
  return parts.length > 2 ? parts.slice(-2).join('/') : path;
}

function renderGraph(fit = false) {
  if (!index || !cy) {
    return;
  }
  const visible = index.visible(expanded);

  // Filter by updates-only if active
  let visibleNodeIds = visible.nodes;
  if (updatesOnly) {
    visibleNodeIds = new Set(
      [...visible.nodes].filter((id) => {
        const node = index!.nodes.get(id);
        return node?.isMain || node?.hasUpdate;
      }),
    );
  }

  const edgeIds = new Set(
    visible.edges
      .filter((e) => visibleNodeIds.has(e.source) && visibleNodeIds.has(e.target))
      .map((edge) => `edge:${edge.id}`),
  );

  const existing = new Set(cy.nodes().map((node) => node.id()));
  let ordinal = existing.size;

  cy.batch(() => {
    cy!.edges().filter((edge) => !edgeIds.has(edge.id())).remove();
    cy!.nodes().filter((node) => !visibleNodeIds.has(node.id())).remove();

    for (const id of visibleNodeIds) {
      const node = index!.nodes.get(id);
      if (!node) {
        continue;
      }
      const data = {
        id,
        label: `${shortName(node.name)}\n${node.version ?? (node.isMain ? 'main' : 'unresolved')}`,
        color: nodeColor(node),
      };
      let item = cy!.getElementById(id);
      if (item.empty()) {
        const parent = index!.incoming.get(id)?.find((edge) => cy!.getElementById(edge.source).nonempty());
        const position = parent
          ? cy!.getElementById(parent.source).position()
          : { x: 0, y: 0 };
        item = cy!.add({
          group: 'nodes',
          data,
          position: {
            x: position.x + Math.cos(ordinal * 2.4) * 100,
            y: position.y + Math.sin(ordinal * 2.4) * 100,
          },
        });
        ordinal++;
      } else {
        item.data(data);
      }
      item.toggleClass('root', id === index!.graph.root);
      item.toggleClass('expanded', expanded.has(id));
    }

    for (const edge of visible.edges) {
      if (!visibleNodeIds.has(edge.source) || !visibleNodeIds.has(edge.target)) {
        continue;
      }
      const eid = `edge:${edge.id}`;
      if (cy!.getElementById(eid).empty()) {
        cy!.add({
          group: 'edges',
          data: {
            id: eid,
            source: edge.source,
            target: edge.target,
            color: color('--vscode-panel-border', '#555555'),
          },
        });
      }
    }
  });

  if (fit) {
    cy.fit(undefined, 40);
  }
}

function renderDetails(nodeId: string | undefined) {
  if (!index || !nodeId) {
    details.innerHTML = '<h2>Select a module</h2><p>Select a node or search result to inspect and expand its dependencies.</p>';
    return;
  }

  const node = index.nodes.get(nodeId);
  if (!node) {
    return;
  }

  const deps = index.dependenciesOf(nodeId);
  const dependents = index.dependentsOf(nodeId);
  const isExpanded = expanded.has(nodeId);

  let html = `<h2>${escapeHtml(node.name)}</h2>`;
  html += `<div class="detail-row"><span class="detail-label">Version:</span> <span class="detail-value">${escapeHtml(node.version ?? (node.isMain ? 'main module' : 'unresolved'))}</span></div>`;
  html += `<div class="detail-row"><span class="detail-label">Type:</span> <span class="detail-value">${node.isMain ? 'Main module' : node.isDirect ? 'Direct dependency' : 'Indirect dependency'}</span></div>`;

  if (node.hasUpdate && node.latestVersion) {
    html += `<div class="detail-row"><span class="detail-label">Update:</span> <span class="detail-value">${escapeHtml(node.version ?? '')} → ${escapeHtml(node.latestVersion)}</span><span class="update-badge">update</span></div>`;
  }

  if (deps.length > 0) {
    html += `<div class="detail-row"><span class="detail-label">Dependencies (${deps.length}):</span><ul>`;
    for (const dep of deps.slice(0, 20)) {
      html += `<li data-goto="${escapeHtml(dep.id)}" title="${escapeHtml(dep.id)}">${escapeHtml(shortName(dep.name))} ${escapeHtml(dep.version ?? '')}</li>`;
    }
    if (deps.length > 20) {
      html += `<li class="detail-label">…and ${deps.length - 20} more</li>`;
    }
    html += `</ul></div>`;
    html += `<button class="expand-btn" data-expand="${escapeHtml(nodeId)}">${isExpanded ? 'Collapse' : 'Expand'} dependencies</button>`;
  }

  if (dependents.length > 0) {
    html += `<div class="detail-row" style="margin-top:8px"><span class="detail-label">Required by (${dependents.length}):</span><ul>`;
    for (const dep of dependents.slice(0, 10)) {
      html += `<li data-goto="${escapeHtml(dep.id)}" title="${escapeHtml(dep.id)}">${escapeHtml(shortName(dep.name))}</li>`;
    }
    if (dependents.length > 10) {
      html += `<li class="detail-label">…and ${dependents.length - 10} more</li>`;
    }
    html += `</ul></div>`;
  }

  details.innerHTML = html;

  details.querySelectorAll('[data-goto]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-goto');
      if (id) {
        selectNode(id);
      }
    });
  });

  const expandBtn = details.querySelector('[data-expand]');
  if (expandBtn) {
    expandBtn.addEventListener('click', () => {
      const id = expandBtn.getAttribute('data-expand');
      if (id) {
        if (expanded.has(id)) {
          expanded.delete(id);
        } else {
          expanded.add(id);
        }
        renderGraph();
        renderDetails(id);
      }
    });
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function selectNode(id: string) {
  selected = id;
  if (cy) {
    cy.nodes().unselect();
    const node = cy.getElementById(id);
    if (node.nonempty()) {
      node.select();
      cy.animate({ center: { eles: node }, duration: 200 });
    }
  }
  renderDetails(id);
}

function renderSearchResults() {
  if (!index) {
    return;
  }
  const query = search.value.trim();
  if (!query) {
    results.innerHTML = '';
    element('search-count').textContent = '';
    return;
  }

  const matches = index.search(query).slice(0, 50);
  element('search-count').textContent =
    matches.length === 50 ? '50+ results' : `${matches.length} result${matches.length !== 1 ? 's' : ''}`;

  results.innerHTML = matches
    .map(
      (n) =>
        `<button class="result-item" data-goto="${escapeHtml(n.id)}" title="${escapeHtml(n.id)}">${escapeHtml(shortName(n.name))} <span class="ver">${escapeHtml(n.version ?? '')}</span></button>`,
    )
    .join('');

  results.querySelectorAll('[data-goto]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-goto');
      if (id) {
        selectNode(id);
      }
    });
  });
}

function updateSummary() {
  if (!index) {
    return;
  }
  const total = index.graph.nodes.length;
  const direct = index.graph.nodes.filter((n) => n.isDirect).length;
  const withUpdates = index.graph.nodes.filter((n) => n.hasUpdate).length;
  const parts = [`${total} modules`, `${direct} direct`];
  if (withUpdates > 0) {
    parts.push(`${withUpdates} with updates`);
  }
  summary.textContent = parts.join(' · ');
}

function initCytoscape() {
  cy = cytoscape({
    container: element('graph'),
    style: graphStyles(),
    wheelSensitivity: 0.3,
  });

  cy.on('tap', 'node', (evt) => {
    const id = evt.target.id();
    selectNode(id);
    // Auto-expand on click
    if (!expanded.has(id)) {
      expanded.add(id);
      renderGraph();
      renderDetails(id);
    }
  });

  cy.on('tap', (evt) => {
    if (evt.target === cy) {
      selected = undefined;
      renderDetails(undefined);
    }
  });
}

// ── Message handling ────────────────────────────────────────────────────────

window.addEventListener('message', (event) => {
  const msg = event.data;

  if (msg.type === 'loading') {
    summary.textContent = 'Loading dependencies…';
    return;
  }

  if (msg.type === 'error') {
    summary.textContent = `Error: ${msg.message}`;
    return;
  }

  if (msg.type === 'graph') {
    const graph = msg.graph as GoDependencyGraph;
    index = new GoDependencyGraphIndex(graph);
    expanded = new Set([graph.root]);
    selected = undefined;

    // Show diagnostics
    if (graph.diagnostics.length > 0) {
      diagnostics.hidden = false;
      diagnostics.textContent = graph.diagnostics.join('\n');
    } else {
      diagnostics.hidden = true;
    }

    // Enable controls
    search.disabled = false;
    element<HTMLButtonElement>('expand-all').disabled = false;
    element<HTMLButtonElement>('fit').disabled = false;
    element<HTMLButtonElement>('reset').disabled = false;
    element<HTMLButtonElement>('updates-only').disabled = !graph.nodes.some((n) => n.hasUpdate);

    element('empty').hidden = graph.nodes.length <= 1;

    updateSummary();
    renderGraph(true);
    renderDetails(undefined);
    return;
  }
});

// ── Toolbar handlers ────────────────────────────────────────────────────────

element('refresh').addEventListener('click', () => {
  vscode.postMessage({ command: 'refresh' });
});

element('fit').addEventListener('click', () => {
  if (cy) {
    cy.fit(undefined, 40);
  }
});

element('reset').addEventListener('click', () => {
  if (index) {
    expanded = new Set([index.graph.root]);
    selected = undefined;
    renderGraph(true);
    renderDetails(undefined);
  }
});

element('expand-all').addEventListener('click', () => {
  if (index) {
    for (const node of index.graph.nodes) {
      expanded.add(node.id);
    }
    renderGraph(true);
  }
});

element('updates-only').addEventListener('click', (evt) => {
  updatesOnly = !updatesOnly;
  (evt.target as HTMLButtonElement).setAttribute('aria-pressed', String(updatesOnly));
  renderGraph(true);
});

element('security-scan').addEventListener('click', () => {
  vscode.postMessage({ command: 'securityScan' });
});

search.addEventListener('input', () => {
  if (searchTimer) {
    clearTimeout(searchTimer);
  }
  searchTimer = setTimeout(renderSearchResults, 200);
});

// ── Init ────────────────────────────────────────────────────────────────────

initCytoscape();
vscode.postMessage({ command: 'ready' });
