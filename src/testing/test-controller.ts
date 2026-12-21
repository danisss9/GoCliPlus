import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { GoModule } from '../types';
import { resolveGoModules } from '../utils';
import { spawnManaged } from '../spawn';
import { logDiagnostic } from '../state';
import {
  parseGoTestListOutput,
  extractTestsFromSource,
  parseGoTestJsonOutput,
  parseGoCoverageProfile,
  computeCoveragePercent,
  computeCoverageByFile,
} from './list-tests';

const REFRESH_DEBOUNCE_MS = 2000;
const LIST_TESTS_TIMEOUT_MS = 60_000;
const COVERAGE_BASELINE_KEY = 'goCliPlus.coverage.baseline';

type TestRunMode = 'run' | 'debug' | 'coverage';

interface ModuleNode {
  module: GoModule;
  item: vscode.TestItem;
  packageItems: Map<string, vscode.TestItem>;
  discoveryInFlight: Promise<void> | null;
}

interface TestData {
  moduleDir: string;
  packageDir: string;
  testName: string;
  file: string;
  line: number;
}

const MODULE_ID_PREFIX = 'module:';
const PACKAGE_ID_PREFIX = 'pkg:';
const TEST_ID_PREFIX = 'test:';

function moduleNodeId(moduleDir: string): string {
  return `${MODULE_ID_PREFIX}${moduleDir}`;
}

function packageNodeId(moduleDir: string, packageDir: string): string {
  return `${PACKAGE_ID_PREFIX}${moduleDir}::${packageDir}`;
}

function testNodeId(moduleDir: string, packageDir: string, testName: string): string {
  return `${TEST_ID_PREFIX}${moduleDir}::${packageDir}::${testName}`;
}

function parseTestItemId(id: string): TestData | null {
  if (id.startsWith(TEST_ID_PREFIX)) {
    const rest = id.slice(TEST_ID_PREFIX.length);
    const parts = rest.split('::');
    if (parts.length >= 3) {
      return {
        moduleDir: parts[0],
        packageDir: parts[1],
        testName: parts.slice(2).join('::'),
        file: '',
        line: 0,
      };
    }
  }
  return null;
}

function looksGenerated(fsPath: string): boolean {
  return /[\\/](vendor|node_modules|\.git|bin|obj)[\\/]/.test(fsPath);
}

async function collectTestFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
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
        stack.push(full);
      } else if (entry.name.endsWith('_test.go') && !looksGenerated(full)) {
        out.push(full);
      }
    }
  }
  return out;
}

class GoTestExplorer implements vscode.Disposable {
  readonly controller: vscode.TestController;
  private readonly output = vscode.window.createOutputChannel('Go CLI Plus: test');
  private readonly moduleNodes = new Map<string, ModuleNode>();
  private readonly testData = new WeakMap<vscode.TestItem, TestData>();
  private readonly disposables: vscode.Disposable[] = [this.output];
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.controller = vscode.tests.createTestController('go-cli-plus', 'Go Tests');
    this.disposables.push(this.controller);

    this.controller.resolveHandler = async (item?: vscode.TestItem) => {
      if (!item) {
        await this.refreshModules();
        return;
      }
      if (item.id.startsWith(MODULE_ID_PREFIX)) {
        const node = this.moduleNodes.get(item.id.slice(MODULE_ID_PREFIX.length));
        if (node) {
          await this.discoverTestsForModule(node);
        }
      }
    };

    this.controller.refreshHandler = () => this.refreshModules();

    const runProfile = this.controller.createRunProfile(
      'Go CLI Plus: Run',
      vscode.TestRunProfileKind.Run,
      (request, token) => this.executeRun(request, token, 'run'),
      true,
    );
    const debugProfile = this.controller.createRunProfile(
      'Go CLI Plus: Debug',
      vscode.TestRunProfileKind.Debug,
      (request, token) => this.executeRun(request, token, 'debug'),
    );
    const coverageProfile = this.controller.createRunProfile(
      'Go CLI Plus: Coverage',
      vscode.TestRunProfileKind.Coverage,
      (request, token) => this.executeRun(request, token, 'coverage'),
    );
    this.disposables.push(runProfile, debugProfile, coverageProfile);

    this.setupWatchers();
  }

  dispose(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }

  private setupWatchers(): void {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*_test.go');
    this.disposables.push(watcher);

    const scheduleRefresh = () => {
      if (this.refreshTimer) {
        clearTimeout(this.refreshTimer);
      }
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = null;
        void this.refreshModules();
      }, REFRESH_DEBOUNCE_MS);
    };

    watcher.onDidCreate(scheduleRefresh);
    watcher.onDidChange(scheduleRefresh);
    watcher.onDidDelete(scheduleRefresh);

    const goModWatcher = vscode.workspace.createFileSystemWatcher('**/go.mod');
    this.disposables.push(goModWatcher);
    goModWatcher.onDidCreate(scheduleRefresh);
    goModWatcher.onDidChange(scheduleRefresh);
    goModWatcher.onDidDelete(scheduleRefresh);
  }

  async refreshModules(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const seenDirs = new Set<string>();

    for (const folder of folders) {
      let modules: GoModule[];
      try {
        modules = await resolveGoModules(folder.uri.fsPath);
      } catch {
        continue;
      }

      for (const mod of modules) {
        seenDirs.add(mod.dir);
        let node = this.moduleNodes.get(mod.dir);
        if (!node) {
          const item = this.controller.createTestItem(
            moduleNodeId(mod.dir),
            mod.name,
            vscode.Uri.file(path.join(mod.dir, 'go.mod')),
          );
          item.canResolveChildren = true;
          this.controller.items.add(item);
          node = { module: mod, item, packageItems: new Map(), discoveryInFlight: null };
          this.moduleNodes.set(mod.dir, node);
        } else {
          node.module = mod;
          node.item.label = mod.name;
        }
      }
    }

    // Remove stale modules
    for (const [dir, node] of this.moduleNodes) {
      if (!seenDirs.has(dir)) {
        this.controller.items.delete(node.item.id);
        this.moduleNodes.delete(dir);
      }
    }
  }

  private async discoverTestsForModule(node: ModuleNode): Promise<void> {
    if (node.discoveryInFlight) {
      return node.discoveryInFlight;
    }

    node.discoveryInFlight = (async () => {
      const { module: mod, item } = node;
      item.busy = true;
      try {
        // Find all test files in the module
        const testFiles = await collectTestFiles(mod.dir);

        // Group by package directory
        const packageMap = new Map<string, Array<{ name: string; file: string; line: number }>>();

        for (const file of testFiles) {
          const packageDir = path.dirname(file);
          const relPackageDir = path.relative(mod.dir, packageDir).replaceAll(path.sep, '/');

          try {
            const content = await fs.promises.readFile(file, 'utf-8');
            const tests = extractTestsFromSource(content);
            if (tests.length > 0) {
              let pkgTests = packageMap.get(relPackageDir);
              if (!pkgTests) {
                pkgTests = [];
                packageMap.set(relPackageDir, pkgTests);
              }
              for (const t of tests) {
                pkgTests.push({ name: t.name, file, line: t.line });
              }
            }
          } catch {
            // Skip unreadable files
          }
        }

        // Build tree items
        item.children.replace([]);
        node.packageItems.clear();

        for (const [pkgDir, tests] of packageMap) {
          const pkgLabel = pkgDir === '' ? '.' : pkgDir;
          const pkgItem = this.controller.createTestItem(
            packageNodeId(mod.dir, pkgDir),
            pkgLabel,
            vscode.Uri.file(path.join(mod.dir, pkgDir)),
          );
          pkgItem.canResolveChildren = false;
          item.children.add(pkgItem);
          node.packageItems.set(pkgDir, pkgItem);

          for (const test of tests) {
            const testItem = this.controller.createTestItem(
              testNodeId(mod.dir, pkgDir, test.name),
              test.name,
              vscode.Uri.file(test.file),
            );
            testItem.range = new vscode.Range(
              new vscode.Position(test.line - 1, 0),
              new vscode.Position(test.line - 1, 0),
            );
            this.testData.set(testItem, {
              moduleDir: mod.dir,
              packageDir: pkgDir,
              testName: test.name,
              file: test.file,
              line: test.line,
            });
            pkgItem.children.add(testItem);
          }
        }

        logDiagnostic(`Discovered tests in ${mod.name}: ${packageMap.size} packages`);
      } catch (error) {
        logDiagnostic(`Test discovery failed for ${mod.name}: ${error}`);
      } finally {
        item.busy = false;
        node.discoveryInFlight = null;
      }
    })();

    return node.discoveryInFlight;
  }

  private async executeRun(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    mode: TestRunMode,
  ): Promise<void> {
    const run = this.controller.createTestRun(request);
    const toRun: Array<{ item: vscode.TestItem; data: TestData }> = [];

    // Collect all test items to run
    const collect = (item: vscode.TestItem) => {
      const data = this.testData.get(item);
      if (data) {
        toRun.push({ item, data });
      }
      item.children.forEach(collect);
    };

    if (request.include) {
      for (const item of request.include) {
        collect(item);
      }
    } else {
      this.controller.items.forEach(collect);
    }

    if (toRun.length === 0) {
      run.end();
      return;
    }

    // Group by module+package for efficient batch execution
    const groups = new Map<string, Array<{ item: vscode.TestItem; data: TestData }>>();
    for (const entry of toRun) {
      const key = `${entry.data.moduleDir}::${entry.data.packageDir}`;
      let group = groups.get(key);
      if (!group) {
        group = [];
        groups.set(key, group);
      }
      group.push(entry);
    }

    for (const [key, entries] of groups) {
      if (token.isCancellationRequested) {
        break;
      }

      const [moduleDir, packageDir] = key.split('::');
      const pkgPath = packageDir === '' ? '.' : `./${packageDir}`;

      // Build go test args
      const args = ['test', '-json'];

      if (mode === 'coverage') {
        const coverProfile = path.join(
          moduleDir,
          `.gocliplus-cover-${Date.now()}.out`,
        );
        args.push('-coverprofile', coverProfile);
      }

      // If running specific tests, add -run filter
      const testNames = entries.map((e) => e.data.testName);
      if (testNames.length > 0 && testNames.length < 50) {
        args.push('-run', `^(${testNames.map(escapeRegExp).join('|')})$`);
      }

      args.push(pkgPath);

      // Mark all as started
      for (const { item } of entries) {
        run.started(item);
      }

      this.output.appendLine(`> go ${args.join(' ')}`);

      let stdout = '';
      let stderr = '';
      const result = await spawnManaged('go', args, {
        cwd: moduleDir,
        shell: true,
        timeoutMs: 300_000,
        onStdout: (chunk) => {
          stdout += chunk;
          this.output.append(chunk);
        },
        onStderr: (chunk) => {
          stderr += chunk;
          this.output.append(chunk);
        },
      });

      // Parse results
      const testResults = parseGoTestJsonOutput(stdout);

      for (const { item, data } of entries) {
        const testResult = testResults.get(data.testName);
        if (testResult) {
          if (testResult.status === 'pass') {
            run.passed(item, testResult.elapsed * 1000);
          } else if (testResult.status === 'fail') {
            const message = new vscode.TestMessage(testResult.output || 'Test failed');
            // Try to find file/line in output
            const locMatch = testResult.output.match(/\.go:(\d+):/);
            if (locMatch) {
              message.location = new vscode.Location(
                vscode.Uri.file(data.file),
                new vscode.Position(parseInt(locMatch[1], 10) - 1, 0),
              );
            }
            run.failed(item, message, testResult.elapsed * 1000);
          } else {
            run.skipped(item);
          }
        } else if (result.exitCode !== 0) {
          run.failed(item, new vscode.TestMessage(stderr || 'Test run failed'));
        } else {
          run.passed(item);
        }
      }

      // Handle coverage
      if (mode === 'coverage') {
        await this.processCoverage(run, moduleDir, entries);
      }
    }

    run.end();
  }

  private async processCoverage(
    run: vscode.TestRun,
    moduleDir: string,
    entries: Array<{ item: vscode.TestItem; data: TestData }>,
  ): Promise<void> {
    // Find the coverage profile file
    const files = await fs.promises.readdir(moduleDir);
    const coverFile = files.find((f) => f.startsWith('.gocliplus-cover-') && f.endsWith('.out'));
    if (!coverFile) {
      return;
    }

    const coverPath = path.join(moduleDir, coverFile);
    try {
      const content = await fs.promises.readFile(coverPath, 'utf-8');
      const blocks = parseGoCoverageProfile(content);
      const overall = computeCoveragePercent(blocks);
      const byFile = computeCoverageByFile(blocks);

      this.output.appendLine(
        `\nCoverage: ${overall.percentage.toFixed(1)}% (${overall.covered}/${overall.total} statements)`,
      );

      // Check threshold
      const config = vscode.workspace.getConfiguration('goCliPlus');
      const threshold = config.get<number>('coverage.threshold.line', 0);
      if (threshold > 0 && overall.percentage < threshold) {
        void vscode.window.showWarningMessage(
          `Coverage ${overall.percentage.toFixed(1)}% is below threshold ${threshold}%`,
        );
      }

      // Store baseline
      const baselineKey = `${COVERAGE_BASELINE_KEY}.${moduleDir}`;
      await this.context.globalState.update(baselineKey, {
        percentage: overall.percentage,
        covered: overall.covered,
        total: overall.total,
        timestamp: Date.now(),
        byFile: Object.fromEntries(byFile),
      });

      // Show coverage summary
      void this.showCoverageSummary(moduleDir, overall, byFile);
    } catch (error) {
      logDiagnostic(`Failed to process coverage: ${error}`);
    } finally {
      // Clean up coverage file
      try {
        await fs.promises.unlink(coverPath);
      } catch {
        // Ignore
      }
    }
  }

  private async showCoverageSummary(
    moduleDir: string,
    overall: { covered: number; total: number; percentage: number },
    byFile: Map<string, { covered: number; total: number; percentage: number }>,
  ): Promise<void> {
    const panel = vscode.window.createWebviewPanel(
      'goCliPlus.coverage',
      `Coverage — ${path.basename(moduleDir)}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true },
    );

    const rows = [...byFile.entries()]
      .sort((a, b) => b[1].percentage - a[1].percentage)
      .map(([file, cov]) => {
        const pct = cov.percentage;
        const color =
          pct >= 80
            ? 'var(--vscode-testing-iconPassed, #4ec27a)'
            : pct >= 50
              ? 'var(--vscode-editorWarning-foreground, #cca700)'
              : 'var(--vscode-errorForeground, #f48771)';
        return `<tr>
          <td class="file-cell">${escapeHtml(file)}</td>
          <td class="num-cell">${cov.covered}/${cov.total}</td>
          <td class="pct-cell" style="color:${color}">${pct.toFixed(1)}%</td>
          <td class="bar-cell"><div class="bar"><div class="bar-fill" style="width:${pct}%;background:${color}"></div></div></td>
        </tr>`;
      })
      .join('');

    const overallColor =
      overall.percentage >= 80
        ? 'var(--vscode-testing-iconPassed, #4ec27a)'
        : overall.percentage >= 50
          ? 'var(--vscode-editorWarning-foreground, #cca700)'
          : 'var(--vscode-errorForeground, #f48771)';

    panel.webview.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Coverage Report</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 20px 24px; }
  h1 { font-size: 1.15em; margin-bottom: 4px; }
  .overall { font-size: 2em; font-weight: 700; margin: 16px 0; color: ${overallColor}; }
  .overall-label { font-size: 0.85em; color: var(--vscode-descriptionForeground); }
  table { width: 100%; border-collapse: collapse; margin-top: 16px; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--vscode-panel-border); font-size: 0.85em; }
  th { color: var(--vscode-descriptionForeground); font-weight: 600; text-transform: uppercase; font-size: 0.75em; }
  .file-cell { font-family: var(--vscode-editor-font-family, monospace); }
  .num-cell { font-family: var(--vscode-editor-font-family, monospace); white-space: nowrap; }
  .pct-cell { font-weight: 700; white-space: nowrap; }
  .bar-cell { width: 120px; }
  .bar { height: 8px; background: var(--vscode-panel-border); border-radius: 4px; overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 4px; }
</style></head>
<body>
  <h1>Coverage Report</h1>
  <div class="overall-label">Overall coverage</div>
  <div class="overall">${overall.percentage.toFixed(1)}%</div>
  <div class="overall-label">${overall.covered} / ${overall.total} statements covered</div>
  <table>
    <thead><tr><th>File</th><th>Covered</th><th>%</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body></html>`;
  }

  async clearCoverageBaseline(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const folder of folders) {
      const key = `${COVERAGE_BASELINE_KEY}.${folder.uri.fsPath}`;
      await this.context.globalState.update(key, undefined);
    }
    vscode.window.showInformationMessage('Coverage baseline cleared.');
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let explorer: GoTestExplorer | undefined;

export function activateTestExplorer(context: vscode.ExtensionContext): void {
  const config = vscode.workspace.getConfiguration('goCliPlus');
  if (!config.get<boolean>('testExplorer.enabled', true)) {
    return;
  }
  explorer = new GoTestExplorer(context);
  context.subscriptions.push(explorer);
}

export function refreshAllTests(): void {
  void explorer?.refreshModules();
}

export function clearCoverageBaseline(): void {
  void explorer?.clearCoverageBaseline();
}

export function showCoverage(): void {
  void vscode.commands.executeCommand('testing.runAll');
}
