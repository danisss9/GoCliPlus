import * as vscode from 'vscode';
import type { PersistedTerminalEntry, TerminalCommandState } from './types';

export const goOutput = vscode.window.createOutputChannel('Go CLI Plus: go');
export const diagnosticOutput = vscode.window.createOutputChannel('Go CLI Plus: diagnostics');

export const extensionTerminals = new Set<vscode.Terminal>();
export const terminalCommandStates = new Map<vscode.Terminal, TerminalCommandState>();
export const depCheckTimeouts = new Map<string, ReturnType<typeof setTimeout>>();

export function setTrackedTerminalRunning(terminal: vscode.Terminal): void {
  terminalCommandStates.set(terminal, 'running');
}

export function setTrackedTerminalFinished(
  terminal: vscode.Terminal,
  exitCode: number | undefined,
): void {
  if (exitCode === undefined) {
    terminalCommandStates.set(terminal, 'killed');
    return;
  }
  if (exitCode === 0) {
    terminalCommandStates.set(terminal, 'terminated');
    return;
  }
  terminalCommandStates.set(terminal, 'errored');
}

export function getTrackedTerminalState(
  terminal: vscode.Terminal,
): TerminalCommandState | undefined {
  return terminalCommandStates.get(terminal);
}

export function clearTrackedTerminalState(terminal: vscode.Terminal): void {
  terminalCommandStates.delete(terminal);
}

const TERMINAL_ENTRIES_KEY = 'terminalEntries';

let _extensionContext: vscode.ExtensionContext;

export function setExtensionContext(ctx: vscode.ExtensionContext): void {
  _extensionContext = ctx;
}

export function getExtensionContext(): vscode.ExtensionContext {
  return _extensionContext;
}

export function logDiagnostic(message: string): void {
  diagnosticOutput.appendLine(`[${new Date().toISOString()}] ${message}`);
}

let terminalStateQueue: Promise<void> = Promise.resolve();

function updateTerminalEntries(
  mutate: (map: Record<string, PersistedTerminalEntry>) => void,
): void {
  terminalStateQueue = terminalStateQueue.then(async () => {
    const map =
      _extensionContext.workspaceState.get<Record<string, PersistedTerminalEntry>>(
        TERMINAL_ENTRIES_KEY,
      ) ?? {};
    mutate(map);
    await _extensionContext.workspaceState.update(TERMINAL_ENTRIES_KEY, map);
  });
}

export function persistTerminalEntry(name: string, entry: PersistedTerminalEntry): void {
  updateTerminalEntries((map) => {
    map[name] = entry;
  });
}

export function removePersistedTerminalEntry(name: string): void {
  updateTerminalEntries((map) => {
    if (Object.prototype.hasOwnProperty.call(map, name)) {
      delete map[name];
    }
  });
}

export function loadPersistedTerminalEntries(): Record<string, PersistedTerminalEntry> {
  return (
    _extensionContext.workspaceState.get<Record<string, PersistedTerminalEntry>>(
      TERMINAL_ENTRIES_KEY,
    ) ?? {}
  );
}
