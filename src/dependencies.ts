import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { goOutput, depCheckTimeouts, logDiagnostic } from './state';
import { parseGoVersion, goVersionSatisfies, parseGoMod } from './pure-utils';
import { invalidateModulesCache } from './utils';
import { spawnManaged } from './spawn';

// ── Timing constants ───────────────────────────────────────────────────────────
const DEP_CHECK_STARTUP_DELAY_MS = 3000;
const DEP_CHECK_CHANGE_DELAY_MS = 2000;

// ── Go spawning ──────────────────────────────────────────────────────────────

export async function spawnGo(args: string[], cwd: string): Promise<number> {
  goOutput.appendLine(`> go ${args.join(' ')}\n`);
  const { exitCode } = await spawnManaged('go', args, {
    cwd,
    shell: true,
    onStdout: (t) => goOutput.append(t),
    onStderr: (t) => goOutput.append(t),
  });
  return exitCode;
}

export function spawnCapture(
  cmd: string,
  args: string[],
  cwd: string,
  shell = true,
  timeoutMs?: number,
): Promise<{ stdout: string; exitCode: number }> {
  return spawnManaged(cmd, args, { cwd, shell, timeoutMs });
}

// ── Go mod download ───────────────────────────────────────────────────────────

export async function runGoModDownload(workspaceRoot: string): Promise<void> {
  goOutput.clear();
  goOutput.show(true);

  const exitCode = await spawnGo(['mod', 'download'], workspaceRoot);

  if (exitCode === 0) {
    vscode.window.showInformationMessage('go mod download completed successfully.');
  } else {
    vscode.window.showErrorMessage(
      "go mod download failed. Check the 'Go CLI Plus: go' output for details.",
    );
  }
}

// ── Dependency checking ───────────────────────────────────────────────────────

const rootDisposables = new Map<string, vscode.Disposable[]>();

export function setupDependencyCheck(context: vscode.ExtensionContext, workspaceRoot: string) {
  if (rootDisposables.has(workspaceRoot)) {
    return;
  }

  const goModPath = path.join(workspaceRoot, 'go.mod');
  const goWorkPath = path.join(workspaceRoot, 'go.work');
  if (!fs.existsSync(goModPath) && !fs.existsSync(goWorkPath)) {
    return;
  }

  const disposables: vscode.Disposable[] = [];
  rootDisposables.set(workspaceRoot, disposables);
  const track = <T extends vscode.Disposable>(d: T): T => {
    disposables.push(d);
    context.subscriptions.push(d);
    return d;
  };

  const config = vscode.workspace.getConfiguration('goCliPlus');
  if (config.get<boolean>('checkDependencies.enabled', true)) {
    scheduleDependencyCheck(workspaceRoot, DEP_CHECK_STARTUP_DELAY_MS);
  }

  // Watch .git/HEAD for branch switches
  const gitHead = path.join(workspaceRoot, '.git', 'HEAD');
  if (fs.existsSync(gitHead)) {
    try {
      const fsWatcher = fs.watch(gitHead, () =>
        scheduleDependencyCheck(workspaceRoot, DEP_CHECK_CHANGE_DELAY_MS),
      );
      fsWatcher.on('error', (err) => logDiagnostic(`fs.watch error for .git/HEAD: ${err}`));
      track({ dispose: () => fsWatcher.close() });
    } catch (err) {
      logDiagnostic(`fs.watch unavailable for .git/HEAD (${err}), falling back to VS Code watcher`);
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(path.join(workspaceRoot, '.git')), 'HEAD'),
      );
      watcher.onDidChange(() => scheduleDependencyCheck(workspaceRoot, DEP_CHECK_CHANGE_DELAY_MS));
      track(watcher);
    }
  }

  // Watch go.mod for changes
  const goModWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(workspaceRoot), 'go.mod'),
  );
  goModWatcher.onDidChange(() => {
    invalidateModulesCache(workspaceRoot);
    scheduleDependencyCheck(workspaceRoot, DEP_CHECK_CHANGE_DELAY_MS);
  });
  goModWatcher.onDidCreate(() => invalidateModulesCache(workspaceRoot));
  goModWatcher.onDidDelete(() => invalidateModulesCache(workspaceRoot));
  track(goModWatcher);

  // Watch go.work for changes
  const goWorkWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(workspaceRoot), 'go.work'),
  );
  goWorkWatcher.onDidChange(() => invalidateModulesCache(workspaceRoot));
  goWorkWatcher.onDidCreate(() => invalidateModulesCache(workspaceRoot));
  goWorkWatcher.onDidDelete(() => invalidateModulesCache(workspaceRoot));
  track(goWorkWatcher);
}

export function teardownDependencyCheck(workspaceRoot: string): void {
  const disposables = rootDisposables.get(workspaceRoot);
  if (disposables) {
    for (const d of disposables) {
      d.dispose();
    }
    rootDisposables.delete(workspaceRoot);
  }

  const timeout = depCheckTimeouts.get(workspaceRoot);
  if (timeout) {
    clearTimeout(timeout);
    depCheckTimeouts.delete(workspaceRoot);
  }

  invalidateModulesCache(workspaceRoot);
}

export function teardownAllDependencyChecks(): void {
  for (const root of [...rootDisposables.keys()]) {
    teardownDependencyCheck(root);
  }
}

export function scheduleDependencyCheck(workspaceRoot: string, delayMs: number) {
  const existing = depCheckTimeouts.get(workspaceRoot);
  if (existing) {
    clearTimeout(existing);
    depCheckTimeouts.delete(workspaceRoot);
  }
  depCheckTimeouts.set(
    workspaceRoot,
    setTimeout(() => {
      depCheckTimeouts.delete(workspaceRoot);
      checkDependencies(workspaceRoot).catch((err) =>
        logDiagnostic(`Dependency check failed: ${err}`),
      );
    }, delayMs),
  );
}

async function checkDependencies(workspaceRoot: string) {
  const config = vscode.workspace.getConfiguration('goCliPlus');
  if (!config.get<boolean>('checkDependencies.enabled', true)) {
    return;
  }

  const goModPath = path.join(workspaceRoot, 'go.mod');
  if (!fs.existsSync(goModPath)) {
    return;
  }

  let parsed: ReturnType<typeof parseGoMod>;
  try {
    const content = await fs.promises.readFile(goModPath, 'utf-8');
    parsed = parseGoMod(content);
  } catch (err) {
    logDiagnostic(`Failed to read go.mod for dependency check: ${err}`);
    return;
  }

  if (Object.keys(parsed.requires).length === 0) {
    return;
  }

  // Check if the module cache has the dependencies by running 'go list -m all'
  const { stdout, exitCode } = await spawnCapture('go', ['list', '-m', 'all'], workspaceRoot);
  if (exitCode !== 0) {
    // go list failed — likely missing modules. Offer to download.
    const action = await vscode.window.showWarningMessage(
      'Go module dependencies may be missing. Run go mod download?',
      'Run go mod download',
    );
    if (action === 'Run go mod download') {
      await runGoModDownload(workspaceRoot);
    }
    return;
  }

  // Check if any required module is missing from the output
  const listedModules = new Set(
    stdout
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/)[0])
      .filter(Boolean),
  );

  const missing: string[] = [];
  for (const dep of Object.keys(parsed.requires)) {
    if (!listedModules.has(dep)) {
      missing.push(dep);
    }
  }

  if (missing.length === 0) {
    return;
  }

  const folderLabel =
    (vscode.workspace.workspaceFolders?.length ?? 0) > 1
      ? ` in ${path.basename(workspaceRoot)}`
      : '';

  const action = await vscode.window.showWarningMessage(
    `${missing.length} module dependency(ies) missing${folderLabel}. Run go mod download?`,
    'Run go mod download',
  );
  if (action === 'Run go mod download') {
    await runGoModDownload(workspaceRoot);
  }
}

// ── Tool version checking ─────────────────────────────────────────────────────

export async function checkToolVersions(workspaceRoot: string) {
  const config = vscode.workspace.getConfiguration('goCliPlus');
  if (!config.get<boolean>('checkToolVersions.enabled', true)) {
    return;
  }

  const goModPath = path.join(workspaceRoot, 'go.mod');
  if (!fs.existsSync(goModPath)) {
    return;
  }

  // Get the required go version from go.mod
  let requiredVersion = '';
  try {
    const content = await fs.promises.readFile(goModPath, 'utf-8');
    const parsed = parseGoMod(content);
    requiredVersion = parsed.goVersion;
  } catch (err) {
    logDiagnostic(`Failed to read go.mod for tool version check: ${err}`);
    return;
  }

  // Get the installed go version
  const { stdout, exitCode } = await spawnCapture('go', ['version'], workspaceRoot);
  if (exitCode !== 0) {
    const action = await vscode.window.showWarningMessage(
      'Go is not installed or not on PATH.',
      'Open Download Page',
    );
    if (action === 'Open Download Page') {
      vscode.env.openExternal(vscode.Uri.parse('https://go.dev/dl/'));
    }
    return;
  }

  const installedVersion = parseGoVersion(stdout);
  if (!installedVersion) {
    logDiagnostic(`Could not parse go version from: ${stdout}`);
    return;
  }

  if (requiredVersion && !goVersionSatisfies(installedVersion, requiredVersion)) {
    const action = await vscode.window.showWarningMessage(
      `Go ${installedVersion} does not satisfy go.mod requirement go ${requiredVersion}`,
      'Open Download Page',
    );
    if (action === 'Open Download Page') {
      vscode.env.openExternal(vscode.Uri.parse('https://go.dev/dl/'));
    }
  }
}
