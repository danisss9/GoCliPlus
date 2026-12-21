import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { GoModule } from './types';
import {
  extensionTerminals,
  clearTrackedTerminalState,
  getTrackedTerminalState,
  getExtensionContext,
  logDiagnostic,
  persistTerminalEntry,
  removePersistedTerminalEntry,
} from './state';
import { findBestModuleForPath, parseGoMod, parseGoWork, findMainPackages } from './pure-utils';

export { isPathInside, validateCustomCommand, semverSatisfies, findBestModuleForPath } from './pure-utils';

// ── Go module resolution ────────────────────────────────────────────────────────

interface ModulesCacheEntry {
  modules: GoModule[];
  signature: string;
}

const modulesCache = new Map<string, ModulesCacheEntry>();

async function fileMtime(filePath: string): Promise<number> {
  try {
    return (await fs.promises.stat(filePath)).mtimeMs;
  } catch {
    return 0;
  }
}

function moduleNameFor(parsed: { module: string }, relativeDir: string, isRoot: boolean): string {
  if (parsed.module) {
    return parsed.module;
  }
  if (isRoot) {
    return 'root';
  }
  return relativeDir.replaceAll(path.sep, '/') || 'root';
}

/**
 * Resolves every Go module in a workspace root. Discovery order:
 * 1. If go.work exists, use its 'use' directives.
 * 2. Otherwise, the root go.mod (if present) plus any nested go.mod files
 *    found by scanning subdirectories (excluding vendor, node_modules, .git).
 */
export async function resolveGoModules(workspaceRoot: string): Promise<GoModule[]> {
  const goWorkPath = path.join(workspaceRoot, 'go.work');
  const rootGoModPath = path.join(workspaceRoot, 'go.mod');

  const hasGoWork = fs.existsSync(goWorkPath);
  const hasRootGoMod = fs.existsSync(rootGoModPath);

  if (!hasGoWork && !hasRootGoMod) {
    return [];
  }

  // Build cache signature from go.work + all known go.mod mtimes
  const modPaths: string[] = [];
  if (hasGoWork) {
    modPaths.push(goWorkPath);
  }
  if (hasRootGoMod) {
    modPaths.push(rootGoModPath);
  }

  // Discover module directories
  let moduleDirs: string[] = [];

  if (hasGoWork) {
    try {
      const goWorkContent = await fs.promises.readFile(goWorkPath, 'utf-8');
      const useDirs = parseGoWork(goWorkContent);
      for (const rel of useDirs) {
        const absDir = path.isAbsolute(rel) ? rel : path.join(workspaceRoot, rel);
        if (fs.existsSync(path.join(absDir, 'go.mod'))) {
          moduleDirs.push(absDir);
          modPaths.push(path.join(absDir, 'go.mod'));
        }
      }
    } catch {
      // Fall through to root-only
    }
  }

  if (moduleDirs.length === 0 && hasRootGoMod) {
    moduleDirs.push(workspaceRoot);
    // Scan for nested modules
    const nested = findNestedGoMods(workspaceRoot);
    for (const rel of nested) {
      const absDir = path.join(workspaceRoot, rel);
      moduleDirs.push(absDir);
      modPaths.push(path.join(absDir, 'go.mod'));
    }
  }

  const mtimes = await Promise.all(modPaths.map((p) => fileMtime(p)));
  const signature = mtimes.join(',');

  const cached = modulesCache.get(workspaceRoot);
  if (cached && cached.signature === signature) {
    return cached.modules;
  }

  const modules: GoModule[] = [];

  for (const dir of moduleDirs) {
    const goModPath = path.join(dir, 'go.mod');
    if (!fs.existsSync(goModPath)) {
      continue;
    }

    let parsed = { module: '', goVersion: '', requires: {} as Record<string, string> };
    try {
      const content = await fs.promises.readFile(goModPath, 'utf-8');
      parsed = parseGoMod(content);
    } catch {
      // Use defaults
    }

    const relativeDir = path.relative(workspaceRoot, dir);
    const isRoot = dir === workspaceRoot;

    // Find main packages (cached per module dir)
    let mainPackages: string[] = [];
    try {
      mainPackages = findMainPackages(dir);
    } catch {
      // Ignore scan errors
    }

    modules.push({
      name: moduleNameFor(parsed, relativeDir, isRoot),
      dir,
      relativeDir: isRoot ? '' : relativeDir,
      goVersion: parsed.goVersion,
      dependencies: parsed.requires,
      isRoot,
      mainPackages,
    });
  }

  modulesCache.set(workspaceRoot, { modules, signature });
  return modules;
}

/** Recursively finds nested go.mod files, returning paths relative to root. */
function findNestedGoMods(root: string, depth = 0): string[] {
  if (depth > 5) {
    return [];
  }
  const results: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const name = entry.name;
    if (
      name === 'vendor' ||
      name === 'node_modules' ||
      name.startsWith('.') ||
      name.startsWith('_') ||
      name === 'testdata'
    ) {
      continue;
    }
    const absDir = path.join(root, name);
    if (fs.existsSync(path.join(absDir, 'go.mod'))) {
      results.push(path.relative(root, absDir));
    }
    results.push(...findNestedGoMods(absDir, depth + 1).map((r) => path.join(name, r)));
  }
  return results;
}

export function invalidateModulesCache(workspaceRoot: string): void {
  modulesCache.delete(workspaceRoot);
}

// ── Workspace helpers ──────────────────────────────────────────────────────────

export async function resolveWorkspaceAndModules(): Promise<{
  workspaceFolder: vscode.WorkspaceFolder;
  workspaceRoot: string;
  modules: GoModule[];
} | null> {
  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    vscode.window.showErrorMessage('No workspace folder open');
    return null;
  }

  let workspaceFolder: vscode.WorkspaceFolder;
  if (workspaceFolders.length === 1) {
    workspaceFolder = workspaceFolders[0];
  } else {
    const picked = await vscode.window.showWorkspaceFolderPick({
      placeHolder: 'Select workspace folder',
    });
    if (!picked) {
      return null;
    }
    workspaceFolder = picked;
  }

  const workspaceRoot = workspaceFolder.uri.fsPath;
  const modules = await resolveGoModules(workspaceRoot);

  if (modules.length === 0) {
    vscode.window.showErrorMessage('No go.mod found in workspace. Run "Go: New Module" to create one.');
    return null;
  }

  return { workspaceFolder, workspaceRoot, modules };
}

export async function pickWorkspaceFolder(): Promise<string | null> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    vscode.window.showErrorMessage('No workspace folder open');
    return null;
  }
  if (folders.length === 1) {
    return folders[0].uri.fsPath;
  }
  const picked = await vscode.window.showWorkspaceFolderPick({
    placeHolder: 'Select workspace folder',
  });
  return picked?.uri.fsPath ?? null;
}

// ── Module selection helpers ───────────────────────────────────────────────────

export function getLastModule(commandKey: string): string | undefined {
  return getExtensionContext().globalState.get<string>(`lastModule.${commandKey}`);
}

export function setLastModule(commandKey: string, moduleName: string): void {
  void getExtensionContext().globalState.update(`lastModule.${commandKey}`, moduleName);
}

export function findModuleByName(modules: GoModule[], name: string): GoModule | undefined {
  return modules.find((m) => m.name === name);
}

export function detectActiveFileModule(modules: GoModule[]): GoModule | null {
  const activeFile = vscode.window.activeTextEditor?.document.uri.fsPath;
  if (!activeFile) {
    return null;
  }
  const name = findBestModuleForPath(activeFile, modules);
  return name ? (findModuleByName(modules, name) ?? null) : null;
}

export async function pickModuleWithCurrentFile(
  modules: GoModule[],
  title: string,
  commandKey?: string,
): Promise<GoModule | null> {
  if (modules.length === 0) {
    vscode.window.showErrorMessage('No Go modules found');
    return null;
  }
  if (modules.length === 1) {
    return modules[0];
  }

  const current = detectActiveFileModule(modules);
  const CURRENT_LABEL = current ? `$(file)  Current module (${current.name})` : null;

  const last = commandKey ? getLastModule(commandKey) : undefined;
  const lastModule = last && !current ? (findModuleByName(modules, last) ?? null) : null;
  const LAST_LABEL = lastModule ? `$(history)  Last used (${lastModule.name})` : null;

  const choices = [
    ...(CURRENT_LABEL ? [CURRENT_LABEL] : []),
    ...(LAST_LABEL ? [LAST_LABEL] : []),
    ...modules.map((m) => m.name),
  ];

  const picked = await vscode.window.showQuickPick(choices, {
    placeHolder: 'Select module',
    title,
  });
  if (!picked) {
    return null;
  }
  if (CURRENT_LABEL && picked === CURRENT_LABEL) {
    if (commandKey && current) {
      setLastModule(commandKey, current.name);
    }
    return current;
  }
  if (LAST_LABEL && picked === LAST_LABEL) {
    return lastModule;
  }
  if (commandKey) {
    setLastModule(commandKey, picked);
  }
  return findModuleByName(modules, picked) ?? null;
}

// ── Main package selection ─────────────────────────────────────────────────────

/**
 * Picks a main package within a module. If the module has exactly one main
 * package, returns it directly. Otherwise shows a QuickPick.
 * Returns the relative package path (e.g. '.' or './cmd/api').
 */
export async function pickMainPackage(
  mod: GoModule,
  title: string,
): Promise<string | null> {
  if (mod.mainPackages.length === 0) {
    vscode.window.showWarningMessage(`No main packages found in ${mod.name}`);
    return null;
  }
  if (mod.mainPackages.length === 1) {
    return mod.mainPackages[0];
  }

  const items = mod.mainPackages.map((pkg) => ({
    label: pkg === '.' ? '$(root-folder)  . (root)' : `$(package)  ${pkg}`,
    description: pkg === '.' ? mod.dir : path.join(mod.dir, pkg),
    pkg,
  }));

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Select main package to run',
    title,
    matchOnDescription: true,
  });
  return picked?.pkg ?? null;
}

// ── Terminal helpers ───────────────────────────────────────────────────────────

const RESTART_CTRL_C_DELAY_MS = 500;

export async function runInTerminal(
  name: string,
  command: string,
  cwd: string,
  options?: {
    successMessage?: string;
    retryLabel?: string;
    onRetry?: () => void;
    longRunning?: boolean;
  },
): Promise<vscode.Terminal> {
  const existing = [...extensionTerminals].find((t) => t.name === name);
  if (existing) {
    const isRunning = getTrackedTerminalState(existing) === 'running';
    if (isRunning) {
      const action = await vscode.window.showInformationMessage(
        `"${name}" is already running. Restart it?`,
        'Restart',
        'Show',
      );
      if (getTrackedTerminalState(existing) !== 'running') {
        extensionTerminals.delete(existing);
        clearTrackedTerminalState(existing);
        removePersistedTerminalEntry(name);
      } else if (action === 'Restart') {
        existing.show();
        existing.sendText('\x03');
        await new Promise<void>((r) => setTimeout(r, RESTART_CTRL_C_DELAY_MS));
        existing.sendText(command);
        return existing;
      } else if (action === 'Show') {
        existing.show();
        return existing;
      } else {
        return existing;
      }
    } else {
      existing.show();
      existing.sendText(command);
      return existing;
    }
  }

  const terminal = vscode.window.createTerminal({ name, cwd });
  extensionTerminals.add(terminal);
  persistTerminalEntry(name, { command, cwd });

  terminal.show();
  terminal.sendText(command);

  const disposable = vscode.window.onDidCloseTerminal(async (closed) => {
    if (closed !== terminal) {
      return;
    }
    disposable.dispose();
    extensionTerminals.delete(closed);
    clearTrackedTerminalState(closed);
    removePersistedTerminalEntry(name);

    const exitStatus = closed.exitStatus;
    if (exitStatus === undefined) {
      return;
    }

    const code = exitStatus.code;
    if (code === undefined) {
      logDiagnostic(`Terminal "${name}" closed without an exit code (killed/forced close).`);
      return;
    }

    if (code === 0) {
      if (options?.successMessage) {
        vscode.window.showInformationMessage(options.successMessage);
      }
    } else {
      const retryLabel = options?.retryLabel;
      if (retryLabel) {
        const action = await vscode.window.showWarningMessage(
          `${name} failed (exit code ${code}).`,
          retryLabel,
        );
        if (action === retryLabel) {
          if (options.onRetry) {
            options.onRetry();
          } else {
            void runInTerminal(name, command, cwd, options);
          }
        }
      } else {
        vscode.window.showWarningMessage(`${name} failed (exit code ${code}).`);
      }
    }
  });

  return terminal;
}

/** Builds a shell-quoted go command string for terminal execution. */
export function buildGoCommand(args: string[]): string {
  return ['go', ...args].join(' ');
}
