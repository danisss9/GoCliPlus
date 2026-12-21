/**
 * Pure utility functions with zero VS Code dependencies.
 * Extracted here so they can be unit-tested without a VS Code host process.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as semver from 'semver';
import type { GoModule, GoBuildError } from './types';

// ── Semver ────────────────────────────────────────────────────────────────────

export function semverSatisfies(installed: string, required: string): boolean {
  const req = required.trim();
  if (!req || req === '*' || req === 'latest') {
    return true;
  }
  try {
    const parsed = semver.valid(installed) ?? semver.coerce(installed);
    if (!parsed) {
      return true;
    }
    return semver.satisfies(parsed, req);
  } catch {
    return true;
  }
}

// ── Command validation ────────────────────────────────────────────────────────

export function validateCustomCommand(command: string): string | null {
  if (!command || command.trim() === '') {
    return 'Command cannot be empty';
  }
  if (/[;|&`$]\s*(rm|del|format|mkfs|dd)\b/i.test(command)) {
    return 'Command contains potentially dangerous operations';
  }
  if (/\$\(|`/.test(command)) {
    return 'Command contains shell substitution which is not allowed';
  }
  if (/[;|&]\s*(powershell|cmd|bash|sh|curl|wget|nc|ncat)\b/i.test(command)) {
    return 'Command contains potentially dangerous chained operations';
  }
  if (/>\s*\/dev\/|>\s*[A-Za-z]:\\/.test(command)) {
    return 'Command contains suspicious output redirection';
  }
  return null;
}

// ── Path containment ───────────────────────────────────────────────────────────

export function isPathInside(parent: string, child: string): boolean {
  const caseSensitive = process.platform !== 'win32';
  const p = caseSensitive ? parent : parent.toLowerCase();
  const c = caseSensitive ? child : child.toLowerCase();
  const rel = path.relative(p, c);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// ── Go module matching ─────────────────────────────────────────────────────────

export function findBestModuleForPath(filePath: string, modules: GoModule[]): string | null {
  const caseSensitive = process.platform !== 'win32';
  const fileDir = path.dirname(filePath);

  let bestMatch: { name: string; dirLen: number } | null = null;

  for (const mod of modules) {
    const dir = caseSensitive ? mod.dir : mod.dir.toLowerCase();
    const target = caseSensitive ? fileDir : fileDir.toLowerCase();
    if (target === dir || target.startsWith(dir + path.sep)) {
      if (!bestMatch || dir.length > bestMatch.dirLen) {
        bestMatch = { name: mod.name, dirLen: dir.length };
      }
    }
  }

  return bestMatch?.name ?? null;
}

// ── go.mod parsing ─────────────────────────────────────────────────────────────

export interface ParsedGoMod {
  module: string;
  goVersion: string;
  requires: Record<string, string>;
}

/**
 * Parses a go.mod file's content into module path, go version, and requires.
 * Handles single-line and block require directives.
 */
export function parseGoMod(content: string): ParsedGoMod {
  const result: ParsedGoMod = { module: '', goVersion: '', requires: {} };
  const lines = content.split(/\r?\n/);
  let inRequireBlock = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    // Strip comments
    const withoutComment = line.replace(/\/\/.*$/, '').trim();
    if (!withoutComment) {
      continue;
    }

    if (withoutComment.startsWith('module ')) {
      result.module = withoutComment.slice('module '.length).trim();
      continue;
    }

    if (withoutComment.startsWith('go ')) {
      result.goVersion = withoutComment.slice('go '.length).trim();
      continue;
    }

    if (withoutComment === 'require (') {
      inRequireBlock = true;
      continue;
    }
    if (inRequireBlock && withoutComment === ')') {
      inRequireBlock = false;
      continue;
    }

    if (withoutComment.startsWith('require ')) {
      const rest = withoutComment.slice('require '.length).trim();
      const parts = rest.split(/\s+/);
      if (parts.length >= 2) {
        result.requires[parts[0]] = parts[1];
      }
      continue;
    }

    if (inRequireBlock) {
      const parts = withoutComment.split(/\s+/);
      if (parts.length >= 2) {
        result.requires[parts[0]] = parts[1];
      }
    }
  }

  return result;
}

// ── go.work parsing ────────────────────────────────────────────────────────────

/**
 * Parses a go.work file to extract the module directories listed in the
 * 'use' directive. Returns relative directory paths.
 */
export function parseGoWork(content: string): string[] {
  const dirs: string[] = [];
  const lines = content.split(/\r?\n/);
  let inUseBlock = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const withoutComment = line.replace(/\/\/.*$/, '').trim();
    if (!withoutComment) {
      continue;
    }

    if (withoutComment === 'use (') {
      inUseBlock = true;
      continue;
    }
    if (inUseBlock && withoutComment === ')') {
      inUseBlock = false;
      continue;
    }

    if (withoutComment.startsWith('use ')) {
      const rest = withoutComment.slice('use '.length).trim();
      // Single-line use directive
      const cleaned = rest.replace(/^\(|\)$/g, '').trim();
      if (cleaned) {
        dirs.push(cleaned);
      }
      continue;
    }

    if (inUseBlock) {
      dirs.push(withoutComment);
    }
  }

  return dirs;
}

// ── Source / test file switching ────────────────────────────────────────────────

export interface ParsedGoFilePath {
  /** Everything before the matched suffix */
  basePath: string;
  /** The matched suffix (e.g. '_test.go' or '.go') */
  suffix: string;
  /** True when the matched suffix is a test suffix */
  isTest: boolean;
}

/**
 * Given a Go source or test file path, splits it into base path and suffix.
 * Go test files end with '_test.go'; regular source files end with '.go'.
 */
export function parseGoFilePath(filePath: string): ParsedGoFilePath | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('_test.go')) {
    return {
      basePath: filePath.slice(0, filePath.length - '_test.go'.length),
      suffix: '_test.go',
      isTest: true,
    };
  }
  if (lower.endsWith('.go')) {
    return {
      basePath: filePath.slice(0, filePath.length - '.go'.length),
      suffix: '.go',
      isTest: false,
    };
  }
  return null;
}

/** Returns candidate sibling paths for a Go base path (source and test). */
export function getGoSiblingPaths(basePath: string): string[] {
  return [basePath + '.go', basePath + '_test.go'];
}

// ── Go build error parsing ─────────────────────────────────────────────────────

/**
 * Parses go build / go vet / go test output into structured errors.
 * Supported formats:
 *   ./file.go:10:5: error message
 *   file.go:10:5: error message
 *   # package/name
 *   file.go:10:5: error message
 */
export function parseGoBuildErrors(rawOutput: string): GoBuildError[] {
  const output = rawOutput.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  const lines = output.split(/\r?\n/);
  const errors: GoBuildError[] = [];

  // Matches: path/to/file.go:line:col: message
  const errorRegex = /^(.+?\.go):(\d+):(\d+):\s*(.+)$/;
  // Matches: path/to/file.go:line: message (no column)
  const errorNoColRegex = /^(.+?\.go):(\d+):\s*(.+)$/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    let match = trimmed.match(errorRegex);
    if (match) {
      errors.push({
        file: match[1],
        line: parseInt(match[2], 10),
        col: parseInt(match[3], 10),
        message: match[4],
        severity: 'error',
      });
      continue;
    }

    match = trimmed.match(errorNoColRegex);
    if (match) {
      errors.push({
        file: match[1],
        line: parseInt(match[2], 10),
        col: 0,
        message: match[3],
        severity: 'error',
      });
    }
  }

  // Deduplicate
  const seen = new Set<string>();
  return errors.filter((e) => {
    const key = `${e.file}:${e.line}:${e.col}:${e.message}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

// ── Go version parsing ─────────────────────────────────────────────────────────

/**
 * Extracts a semver-compatible version from `go version` output.
 * e.g. 'go version go1.22.1 windows/amd64' -> '1.22.1'
 */
export function parseGoVersion(output: string): string | null {
  const match = output.match(/go version go(\d+\.\d+(?:\.\d+)?)/);
  return match ? match[1] : null;
}

/**
 * Compares a go.mod 'go' directive (e.g. '1.22' or '1.22.1') against the
 * installed Go version. Returns true if installed >= required.
 */
export function goVersionSatisfies(installed: string, required: string): boolean {
  const inst = semver.coerce(installed);
  const req = semver.coerce(required);
  if (!inst || !req) {
    return true;
  }
  return semver.gte(inst, req);
}

// ── Main package detection ─────────────────────────────────────────────────────

/**
 * Scans a directory (non-recursively) for .go files containing 'package main'.
 * Returns true if at least one main package file is found.
 */
export function dirHasMainPackage(
  dir: string,
  readdir: (p: string) => string[] = (p) => fs.readdirSync(p),
  readFile: (p: string) => string = (p) => fs.readFileSync(p, 'utf-8'),
): boolean {
  let entries: string[];
  try {
    entries = readdir(dir);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.endsWith('.go') || entry.endsWith('_test.go')) {
      continue;
    }
    try {
      const content = readFile(path.join(dir, entry));
      if (/^package\s+main\b/m.test(content)) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Recursively finds all directories containing a main package under root.
 * Skips vendor/, node_modules/, and directories starting with '.' or '_'
 * (Go tooling ignores those).
 * Returns paths relative to root.
 */
export function findMainPackages(
  root: string,
  readdir: (p: string, opts?: { withFileTypes: boolean }) => Array<{ name: string; isDirectory: boolean }> = (p, opts) =>
    fs.readdirSync(p, { withFileTypes: true }).map((e) => ({ name: e.name, isDirectory: e.isDirectory() })),
  readFile: (p: string) => string = (p) => fs.readFileSync(p, 'utf-8'),
): string[] {
  const results: string[] = [];

  function walk(relDir: string): void {
    const absDir = relDir === '' ? root : path.join(root, relDir);
    let entries: Array<{ name: string; isDirectory: boolean }>;
    try {
      entries = readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    // Check if this directory has a main package
    if (dirHasMainPackage(absDir, (p) => {
      try {
        return fs.readdirSync(p);
      } catch {
        return [];
      }
    }, readFile)) {
      results.push(relDir === '' ? '.' : relDir.replaceAll(path.sep, '/'));
    }

    for (const entry of entries) {
      if (!entry.isDirectory) {
        continue;
      }
      const name = entry.name;
      if (name === 'vendor' || name === 'node_modules' || name.startsWith('.') || name.startsWith('_') || name === 'testdata') {
        continue;
      }
      walk(relDir === '' ? name : `${relDir}/${name}`);
    }
  }

  walk('');
  return results;
}
