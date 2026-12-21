import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { getExtensionContext } from './state';
import { resolveWorkspaceAndModules, pickModuleWithCurrentFile } from './utils';
import { spawnManaged } from './spawn';
import { createAnalysisPanel } from './webview-utils';
import { loadGoDependencyGraph } from './go-graph-loader';
import { buildGoGraphHtml } from './go-graph-html';
import { reviewPackageSecurityForRoot } from './security-command';

const panels = new Map<string, ReturnType<typeof createAnalysisPanel>>();

export async function showGoDependencyGraph(): Promise<void> {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Dependency Graph: Select Module', 'graph');
  if (!mod) {
    return;
  }

  const moduleDir = mod.dir;
  const moduleName = mod.name;
  const key = moduleDir;
  const existing = panels.get(key);
  if (existing && !existing.isDisposed()) {
    existing.panel.reveal(vscode.ViewColumn.Beside);
    return;
  }

  const context = getExtensionContext();
  const assets = vscode.Uri.joinPath(context.extensionUri, 'dist');
  const view = createAnalysisPanel('goDependencyGraph', 'Go Dependency Graph', {
    localResourceRoots: [assets],
  });
  panels.set(key, view);
  view.panel.onDidDispose(() => {
    panels.delete(key);
  });

  let busy = false;
  async function refresh() {
    if (busy || view.isDisposed()) {
      return;
    }
    busy = true;
    await view.panel.webview.postMessage({ type: 'loading' });
    try {
      const graph = await loadGoDependencyGraph(moduleDir, async (args, cwd) => {
        let stdout = '';
        let stderr = '';
        const result = await spawnManaged('go', args, {
          cwd,
          shell: true,
          timeoutMs: 30_000,
          onStdout: (chunk) => {
            stdout += chunk;
          },
          onStderr: (chunk) => {
            stderr += chunk;
          },
        });
        return { ...result, stdout, stderr: stderr || (stdout ? '' : result.stdout) };
      });
      if (!view.isDisposed()) {
        view.setTitle(`Go Graph: ${moduleName}`);
        await view.panel.webview.postMessage({ type: 'graph', graph });
      }
    } catch (error) {
      if (!view.isDisposed()) {
        await view.panel.webview.postMessage({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      busy = false;
    }
  }

  let openingSecurity = false;
  view.onMessage<{ command?: string }>(async (message) => {
    if (message && (message.command === 'ready' || message.command === 'refresh')) {
      return refresh();
    }
    if (message?.command === 'securityScan' && !openingSecurity && !view.isDisposed()) {
      openingSecurity = true;
      try {
        await reviewPackageSecurityForRoot(moduleDir);
      } finally {
        openingSecurity = false;
      }
    }
  });

  const nonce = randomBytes(24).toString('base64');
  const script = view.panel.webview.asWebviewUri(
    vscode.Uri.joinPath(assets, 'go-graph-webview.js'),
  );
  const style = view.panel.webview.asWebviewUri(
    vscode.Uri.joinPath(assets, 'go-graph-webview.css'),
  );
  view.setHtml(buildGoGraphHtml(script.toString(), style.toString(), view.panel.webview.cspSource, nonce));
}
