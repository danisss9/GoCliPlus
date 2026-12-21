import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { parseGoBuildErrors } from './pure-utils';
import { resolveWorkspaceAndModules, pickModuleWithCurrentFile } from './utils';
import { spawnManaged } from './spawn';
import { goOutput, logDiagnostic } from './state';
import { isAIAutoFixEnabled, sendAIAutoFix, sendAIAutoFixForFile } from './copilot-fix';
import type { GoBuildError } from './types';

/**
 * Runs `go build ./...` and `go vet ./...`, captures the output, parses errors,
 * and shows them in a webview with clickable file:line links and AI auto-fix.
 */
export async function checkBuildErrors() {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Check Build Errors: Select Module', 'checkBuildErrors');
  if (!mod) {
    return;
  }

  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Checking build errors in ${mod.name}…`,
      cancellable: false,
    },
    async () => {
      const allErrors: GoBuildError[] = [];

      // Run go build
      goOutput.appendLine('> go build ./...\n');
      const buildResult = await spawnManaged('go', ['build', './...'], {
        cwd: mod.dir,
        shell: true,
        onStdout: (t) => goOutput.append(t),
        onStderr: (t) => goOutput.append(t),
      });
      if (buildResult.exitCode !== 0) {
        allErrors.push(...parseGoBuildErrors(buildResult.stdout + buildResult.standardError));
      }

      // Run go vet
      goOutput.appendLine('\n> go vet ./...\n');
      const vetResult = await spawnManaged('go', ['vet', './...'], {
        cwd: mod.dir,
        shell: true,
        onStdout: (t) => goOutput.append(t),
        onStderr: (t) => goOutput.append(t),
      });
      if (vetResult.exitCode !== 0) {
        allErrors.push(...parseGoBuildErrors(vetResult.stdout + vetResult.standardError));
      }

      return allErrors;
    },
  );

  if (result.length === 0) {
    vscode.window.showInformationMessage('No build errors or vet issues found.');
    return;
  }

  // Deduplicate
  const seen = new Set<string>();
  const uniqueErrors = result.filter((e) => {
    const key = `${e.file}:${e.line}:${e.col}:${e.message}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });

  logDiagnostic(`Found ${uniqueErrors.length} build/vet errors in ${mod.name}`);

  const aiEnabled = isAIAutoFixEnabled();

  // Group errors by file for "fix all in file" support
  const errorsByFile = new Map<string, GoBuildError[]>();
  for (const err of uniqueErrors) {
    const absPath = path.isAbsolute(err.file) ? err.file : path.join(mod.dir, err.file);
    let fileErrors = errorsByFile.get(absPath);
    if (!fileErrors) {
      fileErrors = [];
      errorsByFile.set(absPath, fileErrors);
    }
    fileErrors.push(err);
  }

  // Show in a webview
  const panel = vscode.window.createWebviewPanel(
    'goCliPlus.buildErrors',
    `Build Errors — ${mod.name}`,
    vscode.ViewColumn.One,
    { enableScripts: true },
  );

  const errorRows = uniqueErrors
    .map((e, i) => {
      const absPath = path.isAbsolute(e.file) ? e.file : path.join(mod.dir, e.file);
      const line = e.line > 0 ? e.line : 1;
      const col = e.col > 0 ? e.col : 1;

      // Read the source line for the AI prompt
      let snippet = '';
      try {
        const content = fs.readFileSync(absPath, 'utf-8');
        const lines = content.split(/\r?\n/);
        snippet = lines[line - 1] ?? '';
      } catch {
        // Ignore read errors
      }

      const aiButton = aiEnabled
        ? `<button class="ai-fix-btn" data-action="aiFix" data-index="${i}" title="Ask AI to fix this error">✦ Fix</button>`
        : '';

      return `
      <tr data-index="${i}">
        <td class="severity ${e.severity}">${e.severity === 'error' ? '✖' : '⚠'}</td>
        <td class="location"><a href="#" data-file="${escapeHtml(absPath)}" data-line="${line}" data-col="${col}">${escapeHtml(e.file)}:${line}:${col}</a></td>
        <td class="message">${escapeHtml(e.message)}</td>
        <td class="actions">${aiButton}</td>
      </tr>`;
    })
    .join('');

  // Build "fix all in file" buttons
  const fileFixButtons = aiEnabled
    ? [...errorsByFile.entries()]
        .filter(([, errs]) => errs.length > 1)
        .map(([file, errs]) => {
          const indices = errs.map((e) => uniqueErrors.indexOf(e));
          return `<button class="ai-fix-file-btn" data-action="aiFixFile" data-file="${escapeHtml(file)}" data-indices="${indices.join(',')}">✦ Fix all ${errs.length} in ${escapeHtml(path.basename(file))}</button>`;
        })
        .join('')
    : '';

  // Store error data for AI fix messages
  const errorData = uniqueErrors.map((e) => {
    const absPath = path.isAbsolute(e.file) ? e.file : path.join(mod.dir, e.file);
    const line = e.line > 0 ? e.line : 1;
    let snippet = '';
    try {
      const content = fs.readFileSync(absPath, 'utf-8');
      const lines = content.split(/\r?\n/);
      snippet = lines[line - 1] ?? '';
    } catch {
      // Ignore
    }
    return {
      file: absPath,
      line,
      col: e.col > 0 ? e.col : 1,
      message: e.message,
      snippet,
    };
  });

  panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
  <title>Build Errors — ${escapeHtml(mod.name)}</title>
  <style>
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 16px; }
    h1 { font-size: 1.2em; margin-bottom: 4px; }
    .summary { color: var(--vscode-descriptionForeground); margin-bottom: 16px; }
    .file-fixes { margin-bottom: 12px; display: flex; gap: 8px; flex-wrap: wrap; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--vscode-panel-border); }
    th { color: var(--vscode-descriptionForeground); font-weight: 600; }
    .severity { width: 30px; text-align: center; }
    .severity.error { color: var(--vscode-errorForeground); }
    .severity.warning { color: var(--vscode-editorWarning-foreground); }
    .location { white-space: nowrap; }
    .location a { color: var(--vscode-textLink-foreground); text-decoration: none; }
    .location a:hover { text-decoration: underline; }
    .message { color: var(--vscode-foreground); }
    .actions { width: 60px; text-align: right; }
    .ai-fix-btn, .ai-fix-file-btn {
      padding: 2px 8px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px;
      font-size: 0.78em; cursor: pointer; white-space: nowrap;
      background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    }
    .ai-fix-btn:hover, .ai-fix-file-btn:hover { background: var(--vscode-button-hoverBackground); }
    .ai-fix-file-btn { padding: 4px 12px; font-size: 0.8em; }
  </style>
</head>
<body>
  <h1>Build Errors — ${escapeHtml(mod.name)}</h1>
  <div class="summary">${uniqueErrors.length} issue${uniqueErrors.length !== 1 ? 's' : ''} found in ${errorsByFile.size} file${errorsByFile.size !== 1 ? 's' : ''}</div>
  ${fileFixButtons ? `<div class="file-fixes">${fileFixButtons}</div>` : ''}
  <table>
    <thead><tr><th></th><th>Location</th><th>Message</th><th></th></tr></thead>
    <tbody>${errorRows}</tbody>
  </table>
  <script>
    const vscode = acquireVsCodeApi();
    const errorData = ${JSON.stringify(errorData)};

    document.querySelectorAll('a[data-file]').forEach(a => {
      a.addEventListener('click', (ev) => {
        ev.preventDefault();
        vscode.postMessage({
          command: 'openFile',
          file: a.getAttribute('data-file'),
          line: parseInt(a.getAttribute('data-line') || '1', 10),
          col: parseInt(a.getAttribute('data-col') || '1', 10),
        });
      });
    });

    document.querySelectorAll('[data-action="aiFix"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const index = parseInt(btn.getAttribute('data-index') || '-1', 10);
        if (index >= 0 && index < errorData.length) {
          vscode.postMessage({ command: 'aiFix', index });
        }
      });
    });

    document.querySelectorAll('[data-action="aiFixFile"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const file = btn.getAttribute('data-file');
        const indices = (btn.getAttribute('data-indices') || '').split(',').map(Number);
        vscode.postMessage({ command: 'aiFixFile', file, indices });
      });
    });
  </script>
</body>
</html>`;

  panel.webview.onDidReceiveMessage(async (msg) => {
    if (msg.command === 'openFile') {
      try {
        const uri = vscode.Uri.file(msg.file);
        const doc = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
        const pos = new vscode.Position(Math.max(0, msg.line - 1), Math.max(0, msg.col - 1));
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      } catch (err) {
        vscode.window.showErrorMessage(`Could not open file: ${err}`);
      }
    } else if (msg.command === 'aiFix' && typeof msg.index === 'number') {
      const data = errorData[msg.index];
      if (data) {
        await sendAIAutoFix({
          file: data.file,
          line: data.line,
          kind: 'build-error',
          kindLabel: 'Build Error',
          snippet: data.snippet,
          description: data.message,
          fixHint: `Fix the Go build error: ${data.message}`,
        });
      }
    } else if (msg.command === 'aiFixFile' && msg.file && Array.isArray(msg.indices)) {
      const issues = msg.indices
        .map((i: number) => errorData[i])
        .filter(Boolean)
        .map((d: (typeof errorData)[number]) => ({
          line: d.line,
          kind: 'build-error',
          kindLabel: 'Build Error',
          snippet: d.snippet,
          description: d.message,
          fixHint: `Fix the Go build error: ${d.message}`,
        }));
      if (issues.length > 0) {
        await sendAIAutoFixForFile({
          file: msg.file,
          issues,
          issueType: 'Build Error',
        });
      }
    }
  });
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
