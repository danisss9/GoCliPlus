import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { parseGoFilePath, getGoSiblingPaths } from './pure-utils';

/**
 * Switches between a Go source file (foo.go) and its test file (foo_test.go).
 * If both exist, shows a QuickPick. If only one exists, jumps directly to it.
 */
export async function switchFile() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showErrorMessage('No active editor');
    return;
  }

  const currentPath = editor.document.uri.fsPath;
  const parsed = parseGoFilePath(currentPath);
  if (!parsed) {
    vscode.window.showInformationMessage('Current file is not a Go source or test file');
    return;
  }

  const candidates = getGoSiblingPaths(parsed.basePath);
  const existing = candidates.filter((p) => fs.existsSync(p));

  if (existing.length <= 1) {
    vscode.window.showInformationMessage('No sibling source/test file found');
    return;
  }

  const labelFor = (filePath: string): string => {
    const p = parseGoFilePath(filePath);
    if (p?.isTest) {
      return '$(beaker)  Test (_test.go)';
    }
    return '$(file-code)  Source (.go)';
  };

  type FileItem = vscode.QuickPickItem & { filePath: string };
  const items: FileItem[] = existing.map((p) => ({
    label: labelFor(p),
    filePath: p,
    description: p === currentPath ? '(current)' : undefined,
  }));

  // If there are exactly 2 files and one is the current, jump directly to the other
  const other = existing.find((p) => p !== currentPath);
  if (existing.length === 2 && other) {
    const doc = await vscode.workspace.openTextDocument(other);
    await vscode.window.showTextDocument(doc, editor.viewColumn);
    return;
  }

  const qp = vscode.window.createQuickPick<FileItem>();
  qp.items = items;
  qp.placeholder = 'Switch to source/test file…';
  qp.title = `Switch: ${path.basename(parsed.basePath)}.go`;
  qp.activeItems = items.filter((i) => i.filePath === currentPath);
  qp.matchOnDescription = true;

  const chosen = await new Promise<FileItem | undefined>((resolve) => {
    qp.onDidAccept(() => {
      resolve(qp.selectedItems[0]);
      qp.hide();
    });
    qp.onDidHide(() => resolve(undefined));
    qp.show();
  });
  qp.dispose();

  if (!chosen || chosen.filePath === currentPath) {
    return;
  }

  const doc = await vscode.workspace.openTextDocument(chosen.filePath);
  await vscode.window.showTextDocument(doc, editor.viewColumn);
}
