import * as vscode from 'vscode';
import * as path from 'path';
import type { GoModule, TerminalCommandState } from './types';
import {
  resolveWorkspaceAndModules,
  runInTerminal,
  pickModuleWithCurrentFile,
  pickMainPackage,
  buildGoCommand,
} from './utils';
import {
  extensionTerminals,
  getTrackedTerminalState,
  clearTrackedTerminalState,
  loadPersistedTerminalEntries,
} from './state';
import { parseGoFilePath, isPathInside } from './pure-utils';

// ── Run ───────────────────────────────────────────────────────────────────────

export async function runProject(): Promise<void> {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Run: Select Module', 'run');
  if (!mod) {
    return;
  }

  const pkg = await pickMainPackage(mod, `Go Run: ${mod.name}`);
  if (!pkg) {
    return;
  }

  const config = vscode.workspace.getConfiguration('goCliPlus');
  const runArgs = (config.get<string>('run.args') ?? '').trim();

  const packagePath = pkg === '.' ? '.' : `./${pkg}`;
  const args = ['run', packagePath, ...(runArgs ? runArgs.split(/\s+/) : [])];
  const command = buildGoCommand(args);

  await runInTerminal(`go run (${mod.name})`, command, mod.dir, { longRunning: true });
}

// ── Build ─────────────────────────────────────────────────────────────────────

export async function buildTarget(): Promise<void> {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Build: Select Module', 'build');
  if (!mod) {
    return;
  }

  const config = vscode.workspace.getConfiguration('goCliPlus');
  const extraFlags = (config.get<string>('build.flags') ?? '').trim();

  const args = ['build', ...(extraFlags ? extraFlags.split(/\s+/) : []), './...'];
  await runInTerminal(
    `go build (${mod.name})`,
    buildGoCommand(args),
    mod.dir,
    { successMessage: 'Build succeeded.', retryLabel: 'Retry' },
  );
}

// ── Test ──────────────────────────────────────────────────────────────────────

export async function testTarget(): Promise<void> {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Test: Select Module', 'test');
  if (!mod) {
    return;
  }

  const config = vscode.workspace.getConfiguration('goCliPlus');
  const extraFlags = (config.get<string>('test.flags') ?? '').trim();
  const timeout = (config.get<string>('test.timeout') ?? '').trim();

  const args = [
    'test',
    ...(extraFlags ? extraFlags.split(/\s+/) : []),
    ...(timeout ? ['-timeout', timeout] : []),
    './...',
  ];

  await runInTerminal(
    `go test (${mod.name})`,
    buildGoCommand(args),
    mod.dir,
    { successMessage: 'Tests passed.', retryLabel: 'Retry' },
  );
}

export async function testCurrentFile(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showErrorMessage('No active editor');
    return;
  }

  const currentPath = editor.document.uri.fsPath;
  const parsed = parseGoFilePath(currentPath);
  if (!parsed || !parsed.isTest) {
    vscode.window.showInformationMessage('Current file is not a Go test file (_test.go)');
    return;
  }

  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  // Find the module containing this file
  const mod = modules.find((m) => isPathInside(m.dir, currentPath));
  if (!mod) {
    vscode.window.showErrorMessage('Current file is not inside a Go module');
    return;
  }

  // Extract test function names from the file
  const content = editor.document.getText();
  const testFuncs = extractTestFunctions(content);

  let runFilter = '';
  if (testFuncs.length > 0) {
    const items = [
      { label: '$(list-flat)  All tests in file', value: '' },
      ...testFuncs.map((fn) => ({ label: `$(beaker)  ${fn}`, value: fn })),
    ];
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Select test to run',
      title: `Go Test: ${path.basename(currentPath)}`,
    });
    if (!picked) {
      return;
    }
    runFilter = picked.value;
  }

  // Compute the package path relative to the module
  const fileDir = path.dirname(currentPath);
  const relDir = path.relative(mod.dir, fileDir).replaceAll(path.sep, '/');
  const pkgPath = relDir === '' ? '.' : `./${relDir}`;

  const config = vscode.workspace.getConfiguration('goCliPlus');
  const extraFlags = (config.get<string>('test.flags') ?? '').trim();

  const args = [
    'test',
    ...(extraFlags ? extraFlags.split(/\s+/) : []),
    ...(runFilter ? ['-run', `^${runFilter}$`] : []),
    '-v',
    pkgPath,
  ];

  await runInTerminal(
    `go test (${path.basename(currentPath)})`,
    buildGoCommand(args),
    mod.dir,
    { successMessage: 'Tests passed.', retryLabel: 'Retry' },
  );
}

/** Extracts test function names (TestXxx, BenchmarkXxx) from Go test file content. */
function extractTestFunctions(content: string): string[] {
  const regex = /^func\s+(Test\w+|Benchmark\w+)\s*\(/gm;
  const results: string[] = [];
  let match;
  while ((match = regex.exec(content)) !== null) {
    results.push(match[1]);
  }
  return results;
}

// ── Format ────────────────────────────────────────────────────────────────────

export async function formatProject(): Promise<void> {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Format: Select Module', 'format');
  if (!mod) {
    return;
  }

  const config = vscode.workspace.getConfiguration('goCliPlus');
  const tool = config.get<string>('format.tool', 'gofmt');

  let command: string;
  switch (tool) {
    case 'goimports':
      command = 'goimports -w .';
      break;
    case 'gofumpt':
      command = 'gofumpt -w .';
      break;
    default:
      command = buildGoCommand(['fmt', './...']);
  }

  await runInTerminal(
    `go fmt (${mod.name})`,
    command,
    mod.dir,
    { successMessage: 'Formatting applied.', retryLabel: 'Retry' },
  );
}

// ── Vet / Lint ────────────────────────────────────────────────────────────────

export async function vetProject(): Promise<void> {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Vet: Select Module', 'vet');
  if (!mod) {
    return;
  }

  const config = vscode.workspace.getConfiguration('goCliPlus');
  const tool = config.get<string>('lint.tool', 'vet');

  let command: string;
  switch (tool) {
    case 'staticcheck':
      command = 'staticcheck ./...';
      break;
    case 'golangci-lint':
      command = 'golangci-lint run ./...';
      break;
    default:
      command = buildGoCommand(['vet', './...']);
  }

  await runInTerminal(
    `go vet (${mod.name})`,
    command,
    mod.dir,
    { successMessage: 'Vet passed.', retryLabel: 'Retry' },
  );
}

// ── Clean ─────────────────────────────────────────────────────────────────────

export async function cleanTarget(): Promise<void> {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Clean: Select Module', 'clean');
  if (!mod) {
    return;
  }

  await runInTerminal(
    `go clean (${mod.name})`,
    buildGoCommand(['clean', '-cache', '-testcache', './...']),
    mod.dir,
    { successMessage: 'Clean completed.', retryLabel: 'Retry' },
  );
}

// ── Go mod commands ───────────────────────────────────────────────────────────

export async function modTidy(): Promise<void> {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Mod Tidy: Select Module', 'modTidy');
  if (!mod) {
    return;
  }

  await runInTerminal(
    `go mod tidy (${mod.name})`,
    buildGoCommand(['mod', 'tidy']),
    mod.dir,
    { successMessage: 'go mod tidy completed.', retryLabel: 'Retry' },
  );
}

export async function modDownload(): Promise<void> {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Mod Download: Select Module', 'modDownload');
  if (!mod) {
    return;
  }

  await runInTerminal(
    `go mod download (${mod.name})`,
    buildGoCommand(['mod', 'download']),
    mod.dir,
    { successMessage: 'Dependencies downloaded.', retryLabel: 'Retry' },
  );
}

export async function updatePackages(): Promise<void> {
  const resolved = await resolveWorkspaceAndModules();
  if (!resolved) {
    return;
  }
  const { modules } = resolved;

  const mod = await pickModuleWithCurrentFile(modules, 'Go Update: Select Module', 'update');
  if (!mod) {
    return;
  }

  const confirm = await vscode.window.showWarningMessage(
    `Update all dependencies in ${mod.name} to their latest minor/patch versions?`,
    { modal: true },
    'Update',
  );
  if (confirm !== 'Update') {
    return;
  }

  await runInTerminal(
    `go get -u (${mod.name})`,
    buildGoCommand(['get', '-u', './...']),
    mod.dir,
    { successMessage: 'Dependencies updated. Run "Go: Mod Tidy" to clean up go.mod.', retryLabel: 'Retry' },
  );
}

// ── New module ────────────────────────────────────────────────────────────────

export async function newModule(): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    vscode.window.showErrorMessage('No workspace folder open');
    return;
  }

  let targetDir: string;
  if (folders.length === 1) {
    targetDir = folders[0].uri.fsPath;
  } else {
    const picked = await vscode.window.showWorkspaceFolderPick({
      placeHolder: 'Select workspace folder for the new module',
    });
    if (!picked) {
      return;
    }
    targetDir = picked.uri.fsPath;
  }

  // Check if go.mod already exists
  const fs = await import('fs');
  if (fs.existsSync(path.join(targetDir, 'go.mod'))) {
    vscode.window.showWarningMessage('go.mod already exists in this directory');
    return;
  }

  const moduleName = await vscode.window.showInputBox({
    prompt: 'Enter the module path (e.g. github.com/user/project)',
    placeHolder: 'github.com/user/project',
    validateInput: (value) => {
      if (!value.trim()) {
        return 'Module path cannot be empty';
      }
      if (/\s/.test(value.trim())) {
        return 'Module path cannot contain spaces';
      }
      return null;
    },
  });
  if (!moduleName) {
    return;
  }

  await runInTerminal(
    'go mod init',
    buildGoCommand(['mod', 'init', moduleName.trim()]),
    targetDir,
    { successMessage: `Module ${moduleName.trim()} created.`, retryLabel: 'Retry' },
  );
}

// ── Clear terminals ───────────────────────────────────────────────────────────

interface TerminalItem extends vscode.QuickPickItem {
  terminal: vscode.Terminal;
}

const STATE_ORDER: Record<string, number> = {
  errored: 0,
  killed: 1,
  terminated: 2,
  running: 3,
};

function terminalStateIcon(state: TerminalCommandState): string {
  switch (state) {
    case 'running':
      return '$(play)';
    case 'errored':
      return '$(error)';
    case 'killed':
      return '$(circle-slash)';
    default:
      return '$(check)';
  }
}

export async function clearFinishedTerminals(): Promise<void> {
  const terminals = [...extensionTerminals];
  if (terminals.length === 0) {
    vscode.window.showInformationMessage('No Go CLI Plus terminals.');
    return;
  }
  const persisted = loadPersistedTerminalEntries();
  const items: TerminalItem[] = terminals.map((terminal) => {
    const state: TerminalCommandState = getTrackedTerminalState(terminal) ?? 'terminated';
    return {
      label: `${terminalStateIcon(state)}  ${terminal.name}`,
      description: persisted[terminal.name]?.command ?? '',
      terminal,
    };
  });
  items.sort((a, b) => {
    const stateA = getTrackedTerminalState(a.terminal) ?? 'terminated';
    const stateB = getTrackedTerminalState(b.terminal) ?? 'terminated';
    return (STATE_ORDER[stateA] ?? 2) - (STATE_ORDER[stateB] ?? 2) || a.label.localeCompare(b.label);
  });

  const quickPick = vscode.window.createQuickPick<TerminalItem>();
  quickPick.canSelectMany = true;
  quickPick.title = 'Close terminals (finished terminals are pre-selected)';
  quickPick.placeholder = 'Select terminals to close';
  quickPick.items = items;
  quickPick.selectedItems = items.filter(
    (item) => (getTrackedTerminalState(item.terminal) ?? 'terminated') !== 'running',
  );

  const toClose = await new Promise<TerminalItem[]>((resolve) => {
    quickPick.onDidAccept(() => {
      resolve([...quickPick.selectedItems]);
      quickPick.hide();
    });
    quickPick.onDidHide(() => {
      resolve([]);
    });
    quickPick.show();
  });
  quickPick.dispose();

  for (const item of toClose) {
    item.terminal.dispose();
    clearTrackedTerminalState(item.terminal);
  }
  if (toClose.length > 0) {
    vscode.window.showInformationMessage(
      `Closed ${toClose.length} terminal${toClose.length !== 1 ? 's' : ''}.`,
    );
  }
}
