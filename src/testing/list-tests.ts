/**
 * Pure helpers for parsing `go test -list` output and building test hierarchies.
 * No VS Code dependencies — unit-testable.
 */

/**
 * Extracts test function names from `go test -list .` output.
 * Output format: "TestName" per line, preceded by "ok" or build output.
 */
export function parseGoTestListOutput(stdout: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    // Skip build output, ok lines, and other noise
    if (
      line.startsWith('ok ') ||
      line.startsWith('---') ||
      line.startsWith('===') ||
      line.startsWith('PASS') ||
      line.startsWith('FAIL') ||
      line.startsWith('?') ||
      line.includes('.go:') ||
      line.startsWith('#')
    ) {
      continue;
    }
    // Test names match: TestXxx, BenchmarkXxx, ExampleXxx, FuzzXxx
    if (/^(Test|Benchmark|Example|Fuzz)[A-Z]\w*$/.test(line)) {
      if (!seen.has(line)) {
        seen.add(line);
        names.push(line);
      }
    }
  }

  return names;
}

/**
 * Extracts test function names and their source line numbers from Go test file content.
 * Returns array of { name, line } where line is 1-based.
 */
export function extractTestsFromSource(
  content: string,
): Array<{ name: string; line: number }> {
  const results: Array<{ name: string; line: number }> = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(/^func\s+(Test\w+|Benchmark\w+|Example\w+|Fuzz\w+)\s*\(/);
    if (match) {
      results.push({ name: match[1], line: i + 1 });
    }
  }

  return results;
}

export interface GoTestHierarchyNode {
  label: string;
  children: Map<string, GoTestHierarchyNode>;
  tests: Array<{ name: string; file: string; line: number }>;
}

/**
 * Groups tests by package (directory) into a tree.
 */
export function buildGoTestHierarchy(
  tests: Array<{ name: string; file: string; line: number; packageDir: string }>,
): GoTestHierarchyNode {
  const root: GoTestHierarchyNode = { label: '', children: new Map(), tests: [] };

  for (const test of tests) {
    const parts = test.packageDir.split('/').filter(Boolean);
    let node = root;
    for (const part of parts) {
      let child = node.children.get(part);
      if (!child) {
        child = { label: part, children: new Map(), tests: [] };
        node.children.set(part, child);
      }
      node = child;
    }
    node.tests.push({ name: test.name, file: test.file, line: test.line });
  }

  return root;
}

/**
 * Parses `go test -json` output to extract test results.
 * Returns a map of test name -> result.
 */
export function parseGoTestJsonOutput(
  output: string,
): Map<string, { status: 'pass' | 'fail' | 'skip'; output: string; elapsed: number }> {
  const results = new Map<
    string,
    { status: 'pass' | 'fail' | 'skip'; output: string; elapsed: number }
  >();

  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const event = JSON.parse(trimmed) as {
        Action?: string;
        Test?: string;
        Output?: string;
        Elapsed?: number;
        Package?: string;
      };
      if (event.Test && event.Action) {
        const existing = results.get(event.Test) ?? {
          status: 'pass' as const,
          output: '',
          elapsed: 0,
        };
        if (event.Action === 'output' && event.Output) {
          existing.output += event.Output;
        }
        if (event.Action === 'pass') {
          existing.status = 'pass';
          existing.elapsed = event.Elapsed ?? 0;
        } else if (event.Action === 'fail') {
          existing.status = 'fail';
          existing.elapsed = event.Elapsed ?? 0;
        } else if (event.Action === 'skip') {
          existing.status = 'skip';
          existing.elapsed = event.Elapsed ?? 0;
        }
        results.set(event.Test, existing);
      }
    } catch {
      // Skip unparseable lines
    }
  }

  return results;
}

/**
 * Parses `go test -coverprofile` output (coverage profile format).
 * Format: "file:startLine.startCol,endLine.endCol numStmt count"
 */
export interface GoCoverageBlock {
  file: string;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  numStatements: number;
  count: number;
}

export function parseGoCoverageProfile(content: string): GoCoverageBlock[] {
  const blocks: GoCoverageBlock[] = [];
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('mode:')) {
      continue;
    }

    // Format: file:startLine.startCol,endLine.endCol numStmt count
    const match = trimmed.match(
      /^(.+):(\d+)\.(\d+),(\d+)\.(\d+)\s+(\d+)\s+(\d+)$/,
    );
    if (match) {
      blocks.push({
        file: match[1],
        startLine: parseInt(match[2], 10),
        startCol: parseInt(match[3], 10),
        endLine: parseInt(match[4], 10),
        endCol: parseInt(match[5], 10),
        numStatements: parseInt(match[6], 10),
        count: parseInt(match[7], 10),
      });
    }
  }

  return blocks;
}

/**
 * Computes coverage percentage from coverage blocks.
 * Returns { covered, total, percentage }.
 */
export function computeCoveragePercent(blocks: GoCoverageBlock[]): {
  covered: number;
  total: number;
  percentage: number;
} {
  let covered = 0;
  let total = 0;

  for (const block of blocks) {
    total += block.numStatements;
    if (block.count > 0) {
      covered += block.numStatements;
    }
  }

  return {
    covered,
    total,
    percentage: total > 0 ? (covered / total) * 100 : 0,
  };
}

/**
 * Groups coverage blocks by file and computes per-file percentages.
 */
export function computeCoverageByFile(
  blocks: GoCoverageBlock[],
): Map<string, { covered: number; total: number; percentage: number }> {
  const byFile = new Map<string, GoCoverageBlock[]>();

  for (const block of blocks) {
    let fileBlocks = byFile.get(block.file);
    if (!fileBlocks) {
      fileBlocks = [];
      byFile.set(block.file, fileBlocks);
    }
    fileBlocks.push(block);
  }

  const result = new Map<string, { covered: number; total: number; percentage: number }>();
  for (const [file, fileBlocks] of byFile) {
    result.set(file, computeCoveragePercent(fileBlocks));
  }

  return result;
}
