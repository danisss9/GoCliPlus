import * as vscode from 'vscode';
import * as path from 'path';
import { resolveWorkspaceAndModules, pickModuleWithCurrentFile } from './utils';
import { spawnCapture, spawnGo } from './dependencies';
import { goOutput } from './state';
import { parseGoListUpdates } from './go-graph';
import { parseGoMod } from './pure-utils';
import { createAnalysisPanel, escapeHtml, ANALYSIS_PANEL_CSP, type AnalysisPanel } from './webview-utils';
import * as fs from 'fs';

interface UpdatableModule {
  name: string;
  current: string;
  latest: string;
}

interface UpdateResults {
  modules: UpdatableModule[];
  checkFailed: boolean;
  moduleDir: string;
  moduleName: string;
}

// ── Entry point ──────────────────────────────────────────────────────────────

export async function showPackageUpdates(): Promise<void> {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Package Updates: Select Module', 'packageUpdates');
  if (!mod) {
    return;
  }

  const results = await runChecks(mod.dir, mod.name);
  createPackageUpdatesPanel(mod.dir, mod.name, results);
}

// ── Checks ───────────────────────────────────────────────────────────────────

async function runChecks(moduleDir: string, moduleName: string): Promise<UpdateResults> {
  let modules: UpdatableModule[] | null = null;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Checking for module updates…',
      cancellable: false,
    },
    async (progress) => {
      progress.report({ message: 'go list -u -m all…' });
      modules = await checkForUpdates(moduleDir);
    },
  );

  return {
    modules: modules ?? [],
    checkFailed: modules === null,
    moduleDir,
    moduleName,
  };
}

async function checkForUpdates(moduleDir: string): Promise<UpdatableModule[] | null> {
  const result = await spawnCapture('go', ['list', '-u', '-m', 'all'], moduleDir, true, 60_000);

  if (result.exitCode !== 0) {
    return null;
  }

  const updates = parseGoListUpdates(result.stdout);
  if (updates.size === 0) {
    return [];
  }

  // Read current versions from go.mod for display
  const currentVersions = readCurrentVersions(moduleDir);

  return [...updates.entries()].map(([name, { current, latest }]) => ({
    name,
    current: currentVersions[name] ?? current,
    latest,
  }));
}

function readCurrentVersions(moduleDir: string): Record<string, string> {
  try {
    const content = fs.readFileSync(path.join(moduleDir, 'go.mod'), 'utf-8');
    const parsed = parseGoMod(content);
    return parsed.requires;
  } catch {
    return {};
  }
}

// ── Update actions ───────────────────────────────────────────────────────────

async function updateModules(names: string[], moduleDir: string): Promise<void> {
  // Guard against anything that isn't a valid module path before it reaches a shell
  const safe = names.filter((n) => /^[\w./~-]+$/.test(n));
  if (safe.length === 0) {
    return;
  }

  goOutput.clear();
  goOutput.show(true);

  for (const name of safe) {
    goOutput.appendLine(`> go get ${name}@latest\n`);
    const code = await spawnGo(['get', `${name}@latest`], moduleDir);
    if (code !== 0) {
      vscode.window.showErrorMessage(
        `Failed to update ${name}. See 'Go CLI Plus: go' output for details.`,
      );
      return;
    }
  }

  // Run go mod tidy after updates
  goOutput.appendLine('\n> go mod tidy\n');
  const tidyCode = await spawnGo(['mod', 'tidy'], moduleDir);

  if (tidyCode === 0) {
    vscode.window.showInformationMessage(
      `Updated ${safe.length} module${safe.length !== 1 ? 's' : ''} successfully.`,
    );
  } else {
    vscode.window.showWarningMessage(
      'Modules updated but go mod tidy failed. See output for details.',
    );
  }
}

// ── Webview ──────────────────────────────────────────────────────────────────

interface PackagePanel {
  panel: AnalysisPanel;
  moduleDir: string;
  moduleName: string;
}

interface WebviewMessage {
  command: string;
  modules?: string[];
}

function createPackageUpdatesPanel(
  moduleDir: string,
  moduleName: string,
  results: UpdateResults,
): void {
  const state: PackagePanel = {
    panel: createAnalysisPanel('goPackageUpdates', packageUpdatesTitle(results)),
    moduleDir,
    moduleName,
  };
  renderInto(state, results);
  state.panel.onMessage((m: WebviewMessage) => handleMessage(state, m));
}

function packageUpdatesTitle(results: UpdateResults): string {
  return `Package Updates (${results.modules.length})`;
}

function renderInto(state: PackagePanel, results: UpdateResults): void {
  state.panel.setTitle(packageUpdatesTitle(results));
  state.panel.setHtml(buildWebviewHtml(results));
}

async function reloadPanel(state: PackagePanel): Promise<void> {
  const results = await runChecks(state.moduleDir, state.moduleName);
  renderInto(state, results);
}

async function handleMessage(state: PackagePanel, message: WebviewMessage): Promise<void> {
  switch (message.command) {
    case 'reload':
      await reloadPanel(state);
      return;
    case 'update': {
      const modules = message.modules ?? [];
      if (modules.length === 0) {
        return;
      }
      await updateModules(modules, state.moduleDir);
      await reloadPanel(state);
      return;
    }
  }
}

const RELOAD_SVG =
  '<svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" width="13" height="13"><path d="M13.5 8A5.5 5.5 0 1 1 8 2.5c1.8 0 3.4.87 4.4 2.2L11 6h3.5V2.5L13 4a7 7 0 1 0 .5 4H13.5z" fill="currentColor"/></svg>';

function moduleRows(modules: UpdatableModule[]): string {
  return modules
    .map(
      (m) => /* html */ `
        <tr>
          <td class="check-cell"><input type="checkbox" class="mod-check" data-name="${escapeHtml(m.name)}" checked></td>
          <td class="name-cell">${escapeHtml(m.name)}</td>
          <td class="ver-cell current">${escapeHtml(m.current)}</td>
          <td class="arrow-cell">→</td>
          <td class="ver-cell latest">${escapeHtml(m.latest)}</td>
        </tr>`,
    )
    .join('');
}

function buildWebviewHtml(results: UpdateResults): string {
  const total = results.modules.length;

  const body =
    total === 0
      ? /* html */ `<div class="all-clear">
          <h1>${results.checkFailed ? 'Could not check for updates' : 'All modules are up to date 🎉'}</h1>
          <p class="note">${
            results.checkFailed
              ? 'go list -u -m all could not run (go unavailable or offline).'
              : 'Every dependency matches its latest version.'
          }</p>
          <button class="reload-btn" id="reloadBtn">${RELOAD_SVG}Check again</button>
        </div>`
      : /* html */ `
        <div class="section">
          <div class="section-header">
            <h2>Modules</h2>
            <span class="count-badge">${results.modules.length}</span>
            <span class="section-subtitle">updated via go get + go mod tidy</span>
            <button class="update-btn" id="updateBtn">Update Selected</button>
          </div>
          <table class="pkg-table">
            <thead>
              <tr>
                <th class="check-cell"><input type="checkbox" class="select-all" checked></th>
                <th class="name-cell">Module</th>
                <th class="ver-cell">Current</th>
                <th class="arrow-cell"></th>
                <th class="ver-cell">Latest</th>
              </tr>
            </thead>
            <tbody>${moduleRows(results.modules)}</tbody>
          </table>
        </div>`;

  return /* html */ `<!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="${ANALYSIS_PANEL_CSP}">
    <title>Package Updates</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
      body {
        font-family: var(--vscode-font-family);
        font-size: var(--vscode-font-size);
        color: var(--vscode-foreground);
        background: var(--vscode-editor-background);
        padding: 20px 24px 40px;
        line-height: 1.5;
      }
      .header { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 20px; padding-bottom: 16px; border-bottom: 1px solid var(--vscode-panel-border); }
      h1 { font-size: 1.15em; font-weight: 600; }
      .badge {
        display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 18px;
        padding: 0 6px; border-radius: 9px; font-size: 0.75em; font-weight: 700;
        background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
      }
      .spacer { flex: 1; }
      .reload-btn, .update-btn {
        display: inline-flex; align-items: center; gap: 5px; padding: 4px 12px;
        border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px;
        font-size: 0.8em; font-family: var(--vscode-font-family); cursor: pointer; white-space: nowrap;
      }
      .reload-btn {
        background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.15));
        color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
      }
      .reload-btn:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.25)); }
      .update-btn {
        margin-left: auto;
        background: var(--vscode-button-background); color: var(--vscode-button-foreground);
      }
      .update-btn:hover { background: var(--vscode-button-hoverBackground); }
      .update-btn:disabled { opacity: 0.5; cursor: default; }
      .section { margin-bottom: 28px; }
      .section-header { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
      h2 { font-size: 1em; font-weight: 600; }
      .count-badge {
        font-size: 0.72em; font-weight: 700; padding: 1px 8px; border-radius: 8px;
        background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
      }
      .section-subtitle { font-size: 0.78em; color: var(--vscode-descriptionForeground); }
      .pkg-table { width: 100%; border-collapse: collapse; border: 1px solid var(--vscode-panel-border); border-radius: 6px; overflow: hidden; }
      .pkg-table thead th {
        text-align: left; font-size: 0.75em; font-weight: 600; text-transform: uppercase;
        color: var(--vscode-descriptionForeground);
        padding: 8px 12px; background: var(--vscode-sideBarSectionHeader-background, rgba(128,128,128,0.08));
        border-bottom: 1px solid var(--vscode-panel-border);
      }
      .pkg-table tbody tr { border-bottom: 1px solid var(--vscode-panel-border); }
      .pkg-table tbody tr:last-child { border-bottom: none; }
      .pkg-table tbody tr:hover { background: var(--vscode-list-hoverBackground); }
      .pkg-table td { padding: 7px 12px; font-size: 0.88em; vertical-align: middle; }
      .check-cell { width: 28px; text-align: center; }
      .name-cell { font-family: var(--vscode-editor-font-family, monospace); }
      .ver-cell { font-family: var(--vscode-editor-font-family, monospace); font-size: 0.85em; white-space: nowrap; }
      .ver-cell.current { color: var(--vscode-descriptionForeground); }
      .ver-cell.latest { color: var(--vscode-testing-iconPassed, #4ec27a); }
      .arrow-cell { color: var(--vscode-descriptionForeground); text-align: center; width: 24px; }
      .all-clear { display: flex; flex-direction: column; align-items: center; gap: 16px; padding: 60px 0; text-align: center; }
      .all-clear h1 { color: var(--vscode-testing-iconPassed); }
      .note { font-size: 0.85em; color: var(--vscode-descriptionForeground); }
    </style>
  </head>
  <body>
    <div class="header">
      <h1>Package Updates</h1>
      <span class="badge">${total}</span>
      <span style="font-size:0.82em;color:var(--vscode-descriptionForeground)">${escapeHtml(results.moduleName)}</span>
      <span class="spacer"></span>
      <button class="reload-btn" id="reloadBtn">${RELOAD_SVG}Reload</button>
    </div>
    ${body}
    <script>
      const vscode = acquireVsCodeApi();

      document.getElementById('reloadBtn').addEventListener('click', function () {
        vscode.postMessage({ command: 'reload' });
      });

      var selectAll = document.querySelector('.select-all');
      if (selectAll) {
        selectAll.addEventListener('change', function () {
          document.querySelectorAll('.mod-check').forEach(function (cb) {
            cb.checked = selectAll.checked;
          });
        });
      }

      var updateBtn = document.getElementById('updateBtn');
      if (updateBtn) {
        updateBtn.addEventListener('click', function () {
          const names = [];
          document.querySelectorAll('.mod-check').forEach(function (cb) {
            if (cb.checked) { names.push(cb.getAttribute('data-name')); }
          });
          if (names.length === 0) { return; }
          updateBtn.disabled = true;
          updateBtn.textContent = 'Updating…';
          vscode.postMessage({ command: 'update', modules: names });
        });
      }
    </script>
  </body>
  </html>`;
}
