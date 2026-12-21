import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
  goOutput,
  diagnosticOutput,
  clearTrackedTerminalState,
  extensionTerminals,
  setTrackedTerminalFinished,
  setTrackedTerminalRunning,
  setExtensionContext,
  loadPersistedTerminalEntries,
  removePersistedTerminalEntry,
  depCheckTimeouts,
} from './state';
import {
  runProject,
  buildTarget,
  testTarget,
  testCurrentFile,
  formatProject,
  vetProject,
  cleanTarget,
  modTidy,
  modDownload,
  updatePackages,
  newModule,
  clearFinishedTerminals,
} from './commands';
import { debugProject } from './debug';
import { switchFile } from './switch-file';
import { checkBuildErrors } from './build-errors';
import {
  setupDependencyCheck,
  teardownDependencyCheck,
  teardownAllDependencyChecks,
  scheduleDependencyCheck,
  checkToolVersions,
} from './dependencies';
import { pickWorkspaceFolder } from './utils';
import { killAllManagedChildren } from './spawn';
import { showGoDependencyGraph } from './go-graph-command';
import { reviewPackageSecurityCommand } from './security-command';
import { showPackageUpdates } from './package-updates';
import {
  activateTestExplorer,
  refreshAllTests,
  clearCoverageBaseline,
} from './testing/test-controller';

function folderLooksLikeGo(root: string): boolean {
  try {
    return (
      fs.existsSync(path.join(root, 'go.mod')) || fs.existsSync(path.join(root, 'go.work'))
    );
  } catch {
    return false;
  }
}

export function activate(context: vscode.ExtensionContext) {
  setExtensionContext(context);
  activateTestExplorer(context);

  // ── Clear stale terminal entries from previous sessions ───────────────────
  const persisted = loadPersistedTerminalEntries();
  for (const name of Object.keys(persisted)) {
    removePersistedTerminalEntry(name);
  }

  context.subscriptions.push(
    vscode.window.onDidStartTerminalShellExecution((event) => {
      if (extensionTerminals.has(event.terminal)) {
        setTrackedTerminalRunning(event.terminal);
      }
    }),
    vscode.window.onDidEndTerminalShellExecution((event) => {
      if (extensionTerminals.has(event.terminal)) {
        setTrackedTerminalFinished(event.terminal, event.exitCode);
      }
    }),
    vscode.commands.registerCommand('go-cli-plus.runProject', () => runProject()),
    vscode.commands.registerCommand('go-cli-plus.debugProject', () => debugProject(context)),
    vscode.commands.registerCommand('go-cli-plus.buildTarget', () => buildTarget()),
    vscode.commands.registerCommand('go-cli-plus.testTarget', () => testTarget()),
    vscode.commands.registerCommand('go-cli-plus.testCurrentFile', () => testCurrentFile()),
    vscode.commands.registerCommand('go-cli-plus.formatProject', () => formatProject()),
    vscode.commands.registerCommand('go-cli-plus.vetProject', () => vetProject()),
    vscode.commands.registerCommand('go-cli-plus.cleanTarget', () => cleanTarget()),
    vscode.commands.registerCommand('go-cli-plus.modTidy', () => modTidy()),
    vscode.commands.registerCommand('go-cli-plus.modDownload', () => modDownload()),
    vscode.commands.registerCommand('go-cli-plus.updatePackages', () => updatePackages()),
    vscode.commands.registerCommand('go-cli-plus.showPackageUpdates', () => showPackageUpdates()),
    vscode.commands.registerCommand('go-cli-plus.newModule', () => newModule()),
    vscode.commands.registerCommand('go-cli-plus.switchFile', () => switchFile()),
    vscode.commands.registerCommand('go-cli-plus.checkBuildErrors', () => checkBuildErrors()),
    vscode.commands.registerCommand('go-cli-plus.clearTerminals', () => clearFinishedTerminals()),
    vscode.commands.registerCommand('go-cli-plus.showDependencyGraph', () => showGoDependencyGraph()),
    vscode.commands.registerCommand('go-cli-plus.reviewPackageSecurity', () => reviewPackageSecurityCommand()),
    vscode.commands.registerCommand('go-cli-plus.refreshTests', () => refreshAllTests()),
    vscode.commands.registerCommand('go-cli-plus.clearCoverageBaseline', () => clearCoverageBaseline()),
    vscode.commands.registerCommand('go-cli-plus.showCoverage', () =>
      vscode.commands.executeCommand('testing.runAll'),
    ),
    vscode.commands.registerCommand('go-cli-plus.checkToolVersions', async () => {
      const workspaceRoot = await pickWorkspaceFolder();
      if (workspaceRoot) {
        await checkToolVersions(workspaceRoot);
      }
    }),
    vscode.commands.registerCommand('go-cli-plus.openCommandPalette', () =>
      vscode.commands.executeCommand('workbench.action.quickOpen', '>Go CLI Plus'),
    ),
  );

  // ── Status bar button: opens the command palette filtered to this extension ─
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.name = 'Go CLI Plus';
  statusBarItem.text = 'Go CLI +';
  statusBarItem.tooltip = 'Open the command palette with Go CLI Plus commands';
  statusBarItem.command = 'go-cli-plus.openCommandPalette';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // ── Workspace folder setup ─────────────────────────────────────────────────
  const setupFolder = (root: string) => {
    setupDependencyCheck(context, root);
    if (folderLooksLikeGo(root)) {
      void checkToolVersions(root);
    }
  };

  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    setupFolder(folder.uri.fsPath);
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders((e) => {
      for (const folder of e.added) {
        setupFolder(folder.uri.fsPath);
      }
      for (const folder of e.removed) {
        teardownDependencyCheck(folder.uri.fsPath);
      }
    }),
  );

  context.subscriptions.push(
    vscode.window.onDidCloseTerminal((terminal) => {
      clearTrackedTerminalState(terminal);
    }),
  );

  context.subscriptions.push(goOutput, diagnosticOutput);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('goCliPlus.checkToolVersions.enabled')) {
        const tvEnabled = vscode.workspace
          .getConfiguration('goCliPlus')
          .get<boolean>('checkToolVersions.enabled', true);
        if (tvEnabled) {
          for (const folder of vscode.workspace.workspaceFolders ?? []) {
            if (folderLooksLikeGo(folder.uri.fsPath)) {
              void checkToolVersions(folder.uri.fsPath);
            }
          }
        }
      }
      if (e.affectsConfiguration('goCliPlus.checkDependencies.enabled')) {
        const enabled = vscode.workspace
          .getConfiguration('goCliPlus')
          .get<boolean>('checkDependencies.enabled', true);
        if (enabled) {
          for (const folder of vscode.workspace.workspaceFolders ?? []) {
            scheduleDependencyCheck(folder.uri.fsPath, 500);
          }
        } else {
          for (const [key, timeout] of depCheckTimeouts) {
            clearTimeout(timeout);
            depCheckTimeouts.delete(key);
          }
        }
      }
    }),
  );

  // ── File watcher for go.mod / go.work changes ─────────────────────────────
  const modFileWatcher = vscode.workspace.createFileSystemWatcher('**/{go.mod,go.work}');
  context.subscriptions.push(modFileWatcher);
}

export function deactivate() {
  teardownAllDependencyChecks();
  for (const timeout of depCheckTimeouts.values()) {
    clearTimeout(timeout);
  }
  depCheckTimeouts.clear();
  killAllManagedChildren();
}
