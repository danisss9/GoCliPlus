import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { getExtensionContext, logDiagnostic, goOutput } from './state';
import { createAnalysisPanel, escapeHtml, type AnalysisPanel } from './webview-utils';
import { parseGovulncheckOutput, type GoSecurityReport, type GoVulnFinding } from './security-scan';
import { spawnManaged } from './spawn';
import { parseGoMod } from './pure-utils';
import { isAIAutoFixEnabled, sendAIAutoFix } from './copilot-fix';

const panels = new Map<string, AnalysisPanel>();
const reports = new Map<string, GoSecurityReport>();

/**
 * Runs govulncheck against a module and shows the results in a webview.
 */
export async function reviewPackageSecurityCommand(): Promise<void> {
  if (!vscode.workspace.isTrusted) {
    vscode.window.showWarningMessage('Security scan requires a trusted workspace.');
    return;
  }

  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    vscode.window.showErrorMessage('No workspace folder open');
    return;
  }

  let root: string;
  if (folders.length === 1) {
    root = folders[0].uri.fsPath;
  } else {
    const picked = await vscode.window.showWorkspaceFolderPick({
      placeHolder: 'Select workspace folder to scan',
    });
    if (!picked) {
      return;
    }
    root = picked.uri.fsPath;
  }

  await reviewPackageSecurityForRoot(root);
}

export async function reviewPackageSecurityForRoot(root: string): Promise<void> {
  const config = vscode.workspace.getConfiguration('goCliPlus', vscode.Uri.file(root));
  if (!config.get<boolean>('securityReview.govulncheck.enabled', true)) {
    vscode.window.showInformationMessage('govulncheck scanning is disabled in settings.');
    return;
  }

  // Check if go.mod exists
  const goModPath = path.join(root, 'go.mod');
  if (!fs.existsSync(goModPath)) {
    vscode.window.showWarningMessage('No go.mod found in workspace root.');
    return;
  }

  // Read module path
  let modulePath = '';
  try {
    const content = fs.readFileSync(goModPath, 'utf-8');
    modulePath = parseGoMod(content).module;
  } catch {
    // Continue with empty module path
  }

  // Check if govulncheck is installed
  const checkResult = await spawnManaged('govulncheck', ['-version'], {
    cwd: root,
    shell: true,
    timeoutMs: 10_000,
  });

  if (checkResult.exitCode !== 0) {
    const action = await vscode.window.showWarningMessage(
      'govulncheck is not installed. Install it to scan for known vulnerabilities?',
      'Install govulncheck',
      'Cancel',
    );
    if (action === 'Install govulncheck') {
      await installGovulncheck(root);
      // Re-check after install
      const recheck = await spawnManaged('govulncheck', ['-version'], {
        cwd: root,
        shell: true,
        timeoutMs: 10_000,
      });
      if (recheck.exitCode !== 0) {
        vscode.window.showErrorMessage('govulncheck installation failed. Please install manually: go install golang.org/x/vuln/cmd/govulncheck@latest');
        return;
      }
    } else {
      return;
    }
  }

  // Get or create panel
  const existing = panels.get(root);
  if (existing && !existing.isDisposed()) {
    existing.panel.reveal(vscode.ViewColumn.Beside);
  }

  const panel = existing ?? createAnalysisPanel('goSecurityScan', 'Go Security Scan');
  if (!existing) {
    panels.set(root, panel);
    panel.panel.onDidDispose(() => {
      panels.delete(root);
    });
  }

  panel.setTitle(`Security Scan: ${path.basename(root)}`);
  panel.setHtml(buildLoadingHtml());

  // Run govulncheck
  const report = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Scanning ${path.basename(root)} for vulnerabilities…`,
      cancellable: true,
    },
    async (progress, token) => {
      progress.report({ message: 'Running govulncheck…' });

      goOutput.appendLine('> govulncheck -format=json ./...\n');

      let stdout = '';
      let stderr = '';
      const result = await spawnManaged('govulncheck', ['-format=json', './...'], {
        cwd: root,
        shell: true,
        timeoutMs: 120_000,
        signal: token.isCancellationRequested ? AbortSignal.abort() : undefined,
        onStdout: (chunk) => {
          stdout += chunk;
          goOutput.append(chunk);
        },
        onStderr: (chunk) => {
          stderr += chunk;
          goOutput.append(chunk);
        },
      });

      if (token.isCancellationRequested) {
        return {
          root,
          modulePath,
          findings: [],
          state: 'error' as const,
          errorMessage: 'Scan cancelled.',
        };
      }

      // govulncheck exits with code 3 when vulnerabilities are found — that's not an error
      if (result.exitCode !== 0 && result.exitCode !== 3) {
        logDiagnostic(`govulncheck exited with code ${result.exitCode}: ${stderr}`);
        // Try to parse output anyway — it may contain partial results
        if (!stdout.trim()) {
          return {
            root,
            modulePath,
            findings: [],
            state: 'error' as const,
            errorMessage: `govulncheck failed (exit code ${result.exitCode}): ${stderr.trim().slice(0, 500)}`,
          };
        }
      }

      try {
        return parseGovulncheckOutput(stdout, root, modulePath);
      } catch (error) {
        return {
          root,
          modulePath,
          findings: [],
          state: 'error' as const,
          errorMessage: `Failed to parse govulncheck output: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  );

  reports.set(root, report);
  panel.setTitle(`Security: ${report.findings.length} finding${report.findings.length !== 1 ? 's' : ''} — ${path.basename(root)}`);
  panel.setHtml(buildReportHtml(report));

  panel.onMessage<{ command: string; findingIndex?: number; file?: string; line?: number }>(async (msg) => {
    if (msg.command === 'rescan') {
      await reviewPackageSecurityForRoot(root);
      return;
    }
    if (msg.command === 'aiFix' && msg.findingIndex !== undefined) {
      const currentReport = reports.get(root);
      if (currentReport && msg.findingIndex < currentReport.findings.length) {
        const finding = currentReport.findings[msg.findingIndex];
        await sendAIAutoFix({
          file: path.join(root, 'go.mod'),
          line: 1,
          kind: 'vulnerability',
          kindLabel: 'Security Vulnerability',
          snippet: `require ${finding.modulePath} ${finding.moduleVersion}`,
          description: `${finding.vulnerability.id}: ${finding.vulnerability.summary}`,
          fixHint: finding.fixedVersion
            ? `Update ${finding.modulePath} to version ${finding.fixedVersion} or later. Run: go get ${finding.modulePath}@${finding.fixedVersion}`
            : `Update ${finding.modulePath} to the latest patched version. Run: go get -u ${finding.modulePath}`,
        });
      }
      return;
    }
    if (msg.command === 'openUrl' && msg.file) {
      void vscode.env.openExternal(vscode.Uri.parse(msg.file));
    }
  });

  // Show notification
  if (report.state === 'complete') {
    if (report.findings.length === 0) {
      void vscode.window.showInformationMessage(
        'Security scan complete: no known vulnerabilities found.',
        'View Report',
      ).then((action) => {
        if (action === 'View Report') {
          panel.panel.reveal(vscode.ViewColumn.Beside);
        }
      });
    } else {
      void vscode.window.showWarningMessage(
        `Security scan found ${report.findings.length} vulnerability(ies).`,
        'View Report',
      ).then((action) => {
        if (action === 'View Report') {
          panel.panel.reveal(vscode.ViewColumn.Beside);
        }
      });
    }
  }
}

async function installGovulncheck(root: string): Promise<void> {
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Installing govulncheck…',
      cancellable: false,
    },
    async () => {
      goOutput.clear();
      goOutput.show(true);
      goOutput.appendLine('> go install golang.org/x/vuln/cmd/govulncheck@latest\n');
      await spawnManaged('go', ['install', 'golang.org/x/vuln/cmd/govulncheck@latest'], {
        cwd: root,
        shell: true,
        timeoutMs: 120_000,
        onStdout: (t) => goOutput.append(t),
        onStderr: (t) => goOutput.append(t),
      });
    },
  );
}

// ── HTML builders ───────────────────────────────────────────────────────────

function buildLoadingHtml(): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Security Scan</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 40px; display: flex; flex-direction: column; align-items: center; gap: 16px; }
  .spinner { width: 32px; height: 32px; border: 3px solid var(--vscode-panel-border); border-top-color: var(--vscode-progressBar-background); border-radius: 50%; animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style></head>
<body><div class="spinner"></div><p>Running govulncheck…</p></body></html>`;
}

function buildReportHtml(report: GoSecurityReport): string {
  const aiEnabled = isAIAutoFixEnabled();

  if (report.state === 'error') {
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Security Scan Error</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 20px 24px; }
  .error { color: var(--vscode-errorForeground); }
  button { padding: 4px 12px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; font-size: 0.8em; cursor: pointer; background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.15)); color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); margin-top: 12px; }
</style></head>
<body>
  <h1 class="error">Security Scan Failed</h1>
  <p>${escapeHtml(report.errorMessage ?? 'Unknown error')}</p>
  <button onclick="vscode.postMessage({command:'rescan'})">Retry</button>
  <script>const vscode = acquireVsCodeApi();</script>
</body></html>`;
  }

  const findings = report.findings;
  const total = findings.length;

  if (total === 0) {
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Security Scan</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 20px 24px; }
  .all-clear { display: flex; flex-direction: column; align-items: center; gap: 16px; padding: 60px 0; text-align: center; }
  .all-clear h1 { color: var(--vscode-testing-iconPassed, #4ec27a); }
  .note { font-size: 0.85em; color: var(--vscode-descriptionForeground); }
  button { padding: 4px 12px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; font-size: 0.8em; cursor: pointer; background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.15)); color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); }
</style></head>
<body>
  <div class="all-clear">
    <h1>No vulnerabilities found ✓</h1>
    <p class="note">govulncheck scanned <strong>${escapeHtml(report.modulePath)}</strong> and found no known vulnerabilities.${report.toolVersion ? `\n govulncheck ${escapeHtml(report.toolVersion)}` : ''}</p>
    <button onclick="vscode.postMessage({command:'rescan'})">Rescan</button>
  </div>
  <script>const vscode = acquireVsCodeApi();</script>
</body></html>`;
  }

  const rows = findings
    .map((f, i) => buildFindingRow(f, i, aiEnabled))
    .join('');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<title>Security Scan — ${total} finding${total !== 1 ? 's' : ''}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 20px 24px 40px; line-height: 1.5; }
  .header { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 20px; padding-bottom: 16px; border-bottom: 1px solid var(--vscode-panel-border); }
  h1 { font-size: 1.15em; font-weight: 600; }
  .badge { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 18px; padding: 0 6px; border-radius: 9px; font-size: 0.75em; font-weight: 700; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .spacer { flex: 1; }
  button { display: inline-flex; align-items: center; gap: 5px; padding: 4px 12px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; font-size: 0.8em; font-family: var(--vscode-font-family); cursor: pointer; white-space: nowrap; background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.15)); color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); }
  button:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.25)); }
  .finding { border: 1px solid var(--vscode-panel-border); border-radius: 6px; margin-bottom: 12px; overflow: hidden; }
  .finding-header { display: flex; align: center; gap: 10px; padding: 10px 14px; background: var(--vscode-sideBarSectionHeader-background, rgba(128,128,128,0.08)); cursor: pointer; }
  .finding-header:hover { background: var(--vscode-list-hoverBackground); }
  .finding-id { font-family: var(--vscode-editor-font-family, monospace); font-weight: 700; color: var(--vscode-errorForeground); }
  .finding-summary { flex: 1; font-size: 0.88em; }
  .finding-module { font-family: var(--vscode-editor-font-family, monospace); font-size: 0.78em; color: var(--vscode-descriptionForeground); }
  .finding-body { padding: 12px 14px; display: none; }
  .finding.open .finding-body { display: block; }
  .detail-row { margin-bottom: 8px; font-size: 0.85em; }
  .detail-label { color: var(--vscode-descriptionForeground); font-weight: 600; }
  .detail-value { font-family: var(--vscode-editor-font-family, monospace); }
  .fix-version { color: var(--vscode-testing-iconPassed, #4ec27a); font-weight: 700; }
  .references { margin-top: 8px; }
  .references a { color: var(--vscode-textLink-foreground); font-size: 0.82em; display: block; margin-bottom: 2px; }
  .ai-fix-btn { background: var(--vscode-button-background); color: var(--vscode-button-foreground); margin-top: 8px; }
  .aliases { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 4px; }
  .alias-tag { padding: 1px 6px; border-radius: 3px; font-size: 0.75em; font-family: var(--vscode-editor-font-family, monospace); background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
</style></head>
<body>
  <div class="header">
    <h1>Security Scan</h1>
    <span class="badge">${total}</span>
    <span style="font-size:0.82em;color:var(--vscode-descriptionForeground)">${escapeHtml(report.modulePath)}</span>
    <span class="spacer"></span>
    <button onclick="vscode.postMessage({command:'rescan'})">Rescan</button>
  </div>
  ${rows}
  <script>
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('.finding-header').forEach(function(header) {
      header.addEventListener('click', function() {
        header.parentElement.classList.toggle('open');
      });
    });
    document.querySelectorAll('[data-action]').forEach(function(btn) {
      btn.addEventListener('click', function(ev) {
        ev.stopPropagation();
        var action = btn.getAttribute('data-action');
        var index = parseInt(btn.getAttribute('data-index') || '-1', 10);
        var url = btn.getAttribute('data-url');
        if (action === 'aiFix') {
          vscode.postMessage({ command: 'aiFix', findingIndex: index });
        } else if (action === 'openUrl' && url) {
          vscode.postMessage({ command: 'openUrl', file: url });
        }
      });
    });
  </script>
</body></html>`;
}

function buildFindingRow(finding: GoVulnFinding, index: number, aiEnabled: boolean): string {
  const v = finding.vulnerability;
  const aliases = v.aliases
    .map((a) => `<span class="alias-tag">${escapeHtml(a)}</span>`)
    .join('');

  const refs = v.references
    .slice(0, 5)
    .map((r) => `<a href="#" data-action="openUrl" data-url="${escapeHtml(r)}">${escapeHtml(r)}</a>`)
    .join('');

  const aiButton = aiEnabled
    ? `<button class="ai-fix-btn" data-action="aiFix" data-index="${index}">✓ Auto Fix with AI</button>`
    : '';

  return `
  <div class="finding">
    <div class="finding-header">
      <span class="finding-id">${escapeHtml(v.id)}</span>
      <span class="finding-summary">${escapeHtml(v.summary || 'No summary available')}</span>
      <span class="finding-module">${escapeHtml(finding.modulePath)}@${escapeHtml(finding.moduleVersion)}</span>
    </div>
    <div class="finding-body">
      ${v.details ? `<div class="detail-row"><span class="detail-label">Details:</span><p style="margin-top:4px;font-size:0.85em">${escapeHtml(v.details)}</p></div>` : ''}
      <div class="detail-row"><span class="detail-label">Affected module:</span> <span class="detail-value">${escapeHtml(finding.modulePath)}@${escapeHtml(finding.moduleVersion)}</span></div>
      ${finding.fixedVersion ? `<div class="detail-row"><span class="detail-label">Fixed in:</span> <span class="detail-value fix-version">${escapeHtml(finding.fixedVersion)}</span></div>` : ''}
      ${finding.symbol ? `<div class="detail-row"><span class="detail-label">Affected symbol:</span> <span class="detail-value">${escapeHtml(finding.symbol)}</span></div>` : ''}
      ${aliases ? `<div class="detail-row"><span class="detail-label">Aliases:</span><div class="aliases">${aliases}</div></div>` : ''}
      ${refs ? `<div class="references"><span class="detail-label">References:</span>${refs}</div>` : ''}
      ${aiButton}
    </div>
  </div>`;
}
