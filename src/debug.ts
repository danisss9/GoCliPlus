import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { GoModule } from './types';
import { resolveWorkspaceAndModules, pickModuleWithCurrentFile, pickMainPackage } from './utils';
import { logDiagnostic } from './state';

/**
 * Debug a Go module using the VS Code Go extension's delve integration.
 * Requires the golang.go extension to be installed.
 */
export async function debugProject(context: vscode.ExtensionContext): Promise<void> {
  const goExt = vscode.extensions.getExtension('golang.go');
  if (!goExt) {
    const action = await vscode.window.showWarningMessage(
      'The Go extension (golang.go) is required for debugging. Install it?',
      'Install',
    );
    if (action === 'Install') {
      void vscode.commands.executeCommand('workbench.extensions.search', 'golang.go');
    }
    return;
  }

  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { workspaceFolder, modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Debug: Select Module', 'debug');
  if (!mod) {
    return;
  }

  const pkg = await pickMainPackage(mod, `Go Debug: ${mod.name}`);
  if (!pkg) {
    return;
  }

  const packagePath = pkg === '.' ? '.' : `./${pkg}`;
  const sessionName = `Go Debug (${mod.name})`;

  const config = vscode.workspace.getConfiguration('goCliPlus');
  const runArgs = (config.get<string>('run.args') ?? '').trim();

  const started = await vscode.debug.startDebugging(workspaceFolder, {
    type: 'go',
    request: 'launch',
    name: sessionName,
    mode: 'debug',
    program: pkg === '.' ? mod.dir : path.join(mod.dir, pkg),
    cwd: mod.dir,
    args: runArgs ? runArgs.split(/\s+/) : [],
    showLog: true,
    logOutput: 'debugger',
  });

  if (!started) {
    vscode.window.showErrorMessage(
      `Failed to start the Go debug session for "${packagePath}". ` +
        'Make sure the Go extension is installed and delve is available.',
    );
    return;
  }

  logDiagnostic(`Started Go debug session for ${mod.name} (package "${packagePath}")`);
  void context;
}
