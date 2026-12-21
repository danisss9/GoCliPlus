/**
 * Pure functions for parsing govulncheck JSON output.
 * No VS Code dependencies — unit-testable.
 */

export interface GoVulnerability {
  /** CVE/GHSA ID (e.g. 'GO-2024-1234') */
  id: string;
  /** OSV ID if different */
  osvId?: string;
  /** Brief description */
  summary: string;
  /** Detailed description */
  details: string;
  /** Aliases (CVE IDs etc.) */
  aliases: string[];
  /** References/URLs */
  references: string[];
}

export interface GoVulnFinding {
  /** The vulnerability details */
  vulnerability: GoVulnerability;
  /** Affected module path */
  modulePath: string;
  /** Affected module version */
  moduleVersion: string;
  /** Fixed version if available */
  fixedVersion?: string;
  /** Symbol/function path where the vulnerability is reachable */
  symbol?: string;
  /** Package path within the module */
  packagePath?: string;
}

export interface GoSecurityReport {
  /** Module directory that was scanned */
  root: string;
  /** Module path from go.mod */
  modulePath: string;
  /** All findings */
  findings: GoVulnFinding[];
  /** Scan state */
  state: 'complete' | 'error' | 'not-installed';
  /** Error message if state is 'error' */
  errorMessage?: string;
  /** govulncheck version used */
  toolVersion?: string;
}

interface GovulncheckOsv {
  id?: string;
  summary?: string;
  details?: string;
  aliases?: string[];
  affected?: Array<{
    package?: { name?: string };
    ranges?: Array<{
      events?: Array<{ fixed?: string }>;
    }>;
  }>;
  references?: Array<{ url?: string }>;
}

interface GovulncheckFinding {
  vulnerability?: {
    id?: string;
    osv?: string;
    summary?: string;
    details?: string;
    aliases?: string[];
    references?: Array<{ url?: string }>;
  };
  module?: {
    path?: string;
    version?: string;
    fixedVersion?: string;
  };
  package?: {
    path?: string;
  };
  symbol?: {
    name?: string;
    packagePath?: string;
  };
}

interface GovulncheckJsonOutput {
  config?: {
    version?: string;
  };
  finding?: GovulncheckFinding[];
  osv?: GovulncheckOsv[];
}

/**
 * Parses govulncheck JSON output into a structured security report.
 * Supports both single JSON object and NDJSON (one object per line) formats.
 */
export function parseGovulncheckOutput(
  output: string,
  root: string,
  modulePath: string,
): GoSecurityReport {
  const findings: GoVulnFinding[] = [];
  let toolVersion: string | undefined;

  // Try single JSON object first
  let parsed: GovulncheckJsonOutput | null = null;
  try {
    parsed = JSON.parse(output) as GovulncheckJsonOutput;
  } catch {
    parsed = null;
  }

  if (parsed) {
    toolVersion = parsed.config?.version;

    const osvMap = new Map<string, GovulncheckOsv>();
    for (const osv of parsed.osv ?? []) {
      if (osv.id) {
        osvMap.set(osv.id, osv);
      }
    }

    for (const f of parsed.finding ?? []) {
      const vulnId = f.vulnerability?.id ?? f.vulnerability?.osv ?? '';
      if (!vulnId) {
        continue;
      }

      const osv = osvMap.get(vulnId);
      let fixedVersion = f.module?.fixedVersion;

      if (!fixedVersion && osv?.affected) {
        for (const affected of osv.affected) {
          for (const range of affected.ranges ?? []) {
            for (const event of range.events ?? []) {
              if (event.fixed) {
                fixedVersion = event.fixed;
                break;
              }
            }
          }
        }
      }

      findings.push({
        vulnerability: {
          id: vulnId,
          osvId: f.vulnerability?.osv,
          summary: f.vulnerability?.summary ?? osv?.summary ?? '',
          details: f.vulnerability?.details ?? osv?.details ?? '',
          aliases: f.vulnerability?.aliases ?? osv?.aliases ?? [],
          references: (f.vulnerability?.references ?? osv?.references ?? [])
            .map((r) => r.url ?? '')
            .filter(Boolean),
        },
        modulePath: f.module?.path ?? '',
        moduleVersion: f.module?.version ?? '',
        fixedVersion,
        symbol: f.symbol?.name,
        packagePath: f.package?.path ?? f.symbol?.packagePath,
      });
    }

    return { root, modulePath, findings, state: 'complete', toolVersion };
  }

  // Fall back to NDJSON (one JSON object per line)
  const lines = output.split(/\r?\n/).filter((l) => l.trim());
  const findingsMap = new Map<string, GoVulnFinding>();
  const osvMap = new Map<string, GovulncheckOsv>();

  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as GovulncheckJsonOutput;
      if (obj.config?.version) {
        toolVersion = obj.config.version;
      }
      for (const osv of obj.osv ?? []) {
        if (osv.id) {
          osvMap.set(osv.id, osv);
        }
      }
      for (const f of obj.finding ?? []) {
        const vulnId = f.vulnerability?.id ?? f.vulnerability?.osv ?? '';
        const modPath = f.module?.path ?? '';
        const key = `${vulnId}:${modPath}`;
        if (!findingsMap.has(key) && vulnId) {
          const osv = osvMap.get(vulnId);
          findingsMap.set(key, {
            vulnerability: {
              id: vulnId,
              osvId: f.vulnerability?.osv,
              summary: f.vulnerability?.summary ?? osv?.summary ?? '',
              details: f.vulnerability?.details ?? osv?.details ?? '',
              aliases: f.vulnerability?.aliases ?? osv?.aliases ?? [],
              references: (f.vulnerability?.references ?? osv?.references ?? [])
                .map((r) => r.url ?? '')
                .filter(Boolean),
            },
            modulePath: modPath,
            moduleVersion: f.module?.version ?? '',
            fixedVersion: f.module?.fixedVersion,
            symbol: f.symbol?.name,
            packagePath: f.package?.path ?? f.symbol?.packagePath,
          });
        }
      }
    } catch {
      // Skip unparseable lines
    }
  }

  return {
    root,
    modulePath,
    findings: [...findingsMap.values()],
    state: 'complete',
    toolVersion,
  };
}
