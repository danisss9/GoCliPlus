import * as vscode from 'vscode';

export type AIProvider = 'copilot' | 'claude';

export interface AIFixOptions {
  /** Absolute path of the file containing the issue */
  file: string;
  /** 1-based line number */
  line: number;
  /** Machine-readable issue kind (e.g. 'build-error') */
  kind: string;
  /** Human-readable label for the kind (e.g. 'Build Error') */
  kindLabel: string;
  /** The code snippet as shown in the webview */
  snippet: string;
  /** Short description of the problem */
  description: string;
  /** Concrete fix instruction */
  fixHint: string;
}

export interface AIFixFileOptions {
  /** Absolute path of the file */
  file: string;
  /** All issues in the file */
  issues: Array<{
    line: number;
    kind: string;
    kindLabel: string;
    snippet: string;
    description: string;
    fixHint: string;
  }>;
  /** Context label for the title (e.g. 'Build Error') */
  issueType: string;
}

/** Gets the configured AI provider from settings. */
export function getAIProvider(): AIProvider {
  const config = vscode.workspace.getConfiguration('goCliPlus');
  const provider = config.get<string>('ai.provider', 'copilot');
  return provider === 'claude' ? 'claude' : 'copilot';
}

/** Returns true when AI auto-fix buttons should be shown. */
export function isAIAutoFixEnabled(): boolean {
  const config = vscode.workspace.getConfiguration('goCliPlus');
  return config.get<boolean>('ai.autoFixEnabled', true);
}

/** Opens AI Chat (Copilot or Claude Code) with a fix prompt for a single issue. */
export async function sendAIAutoFix(opts: AIFixOptions): Promise<void> {
  const prompt = buildSinglePrompt(opts);
  await openAIChatWithPrompt(prompt, getAIProvider());
}

/** Opens AI Chat (Copilot or Claude Code) with a fix prompt covering all issues in a single file. */
export async function sendAIAutoFixForFile(opts: AIFixFileOptions): Promise<void> {
  const prompt = buildFilePrompt(opts);
  await openAIChatWithPrompt(prompt, getAIProvider());
}

async function openAIChatWithPrompt(prompt: string, provider: AIProvider): Promise<void> {
  const providerName = provider === 'claude' ? 'Claude Code' : 'GitHub Copilot';

  try {
    if (provider === 'claude') {
      await vscode.commands.executeCommand(
        'claude-vscode.editor.open',
        undefined,
        prompt,
        vscode.ViewColumn.Active,
      );
    } else {
      await vscode.commands.executeCommand('workbench.action.chat.open', {
        query: prompt,
      });
    }
  } catch {
    await vscode.env.clipboard.writeText(prompt);
    vscode.window.showWarningMessage(
      `${providerName} does not appear to be available. The fix prompt has been copied to your clipboard.`,
    );
  }
}

function buildSinglePrompt(opts: AIFixOptions): string {
  return [
    `**[Go CLI Plus] Auto Fix — ${opts.kindLabel}**`,
    ``,
    `**File:** \`${opts.file}\` (Line ${opts.line})`,
    `**Issue type:** ${opts.kindLabel} (\`${opts.kind}\`)`,
    ``,
    `**Code snippet (line ${opts.line}):**`,
    `\`\`\`go`,
    opts.snippet.trim(),
    `\`\`\``,
    ``,
    `**Problem:** ${opts.description}`,
    ``,
    `**Fix:** ${opts.fixHint}`,
    ``,
    `Please open \`${opts.file}\`, locate line ${opts.line}, and apply the fix described above. ` +
      `Ensure the change is minimal and correct. Do not alter unrelated code.`,
  ].join('\n');
}

function buildFilePrompt(opts: AIFixFileOptions): string {
  const issueCount = opts.issues.length;
  const issueLines = opts.issues
    .map((issue, i) => {
      return [
        `### Issue ${i + 1} — ${issue.kindLabel} (Line ${issue.line})`,
        ``,
        `**Code snippet:**`,
        `\`\`\`go`,
        issue.snippet.trim(),
        `\`\`\``,
        ``,
        `**Problem:** ${issue.description}`,
        `**Fix:** ${issue.fixHint}`,
      ].join('\n');
    })
    .join('\n\n');

  return [
    `**[Go CLI Plus] Auto Fix All — ${issueCount} ${opts.issueType}${issueCount !== 1 ? 's' : ''} in \`${opts.file}\`**`,
    ``,
    issueLines,
    ``,
    `Please open \`${opts.file}\` and fix all ${issueCount} issue${issueCount !== 1 ? 's' : ''} listed above. ` +
      `Apply each fix at the correct line. Ensure changes are minimal and correct. Do not alter unrelated code.`,
  ].join('\n');
}
