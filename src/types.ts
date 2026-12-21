import * as vscode from 'vscode';

/**
 * A Go module — a directory containing a go.mod file.
 * The workspace root is a module when it has a go.mod; additional modules
 * are discovered via go.work (Go workspace) or by scanning subdirectories.
 */
export interface GoModule {
  /** Module path from go.mod (e.g. 'github.com/user/project') or dir-based fallback */
  name: string;
  /** Absolute path of the directory containing go.mod */
  dir: string;
  /** Directory relative to the workspace root; '' for the root module */
  relativeDir: string;
  /** The 'go' directive version from go.mod (e.g. '1.22') */
  goVersion: string;
  /** Direct requires from go.mod */
  dependencies: Record<string, string>;
  /** True for the workspace root module */
  isRoot: boolean;
  /** Main packages found in this module (dirs with package main) */
  mainPackages: string[];
}

export interface PersistedTerminalEntry {
  command: string;
  cwd: string;
}

export type TerminalCommandState = 'running' | 'terminated' | 'errored' | 'killed';

export interface GoBuildError {
  file: string;
  line: number;
  col: number;
  message: string;
  severity: 'error' | 'warning';
}
