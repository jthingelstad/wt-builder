/**
 * `npm run audit:ci`: the dependency audit CI runs, and it fails the build.
 *
 * Until 2026-12-24 the workflow ran `npm audit` under `continue-on-error`, so
 * a high advisory sat red on every run and stopped nothing. Now any advisory
 * npm reports, at any severity, fails unless `scripts/audit-exceptions.json`
 * names it: its GHSA id, the package, the reason it is tolerated, and
 * `removeWhen`, the fixed version that lets the exception go. A fix (a bump,
 * or an `overrides` pin in package.json) always beats an exception.
 *
 * It also fails on an exception nothing matches any more (the fix shipped:
 * delete the line), on a malformed exception, and when the registry gives no
 * report after three tries (re-run the job; a silent pass would be the old
 * hole again).
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface Exception {
  /** GHSA-xxxx-xxxx-xxxx, as the advisory's URL ends. */
  ghsa: string;
  package: string;
  /** Why it is tolerated here. */
  reason: string;
  /** What lets it go: the fixed version, and what has to carry it. */
  removeWhen: string;
}

export interface Advisory {
  ghsa: string;
  package: string;
  severity: string;
  title: string;
}

export interface Verdict {
  ok: boolean;
  /** Advisories on no exception: these fail the build. */
  unexcepted: Advisory[];
  /** Advisories an exception covers: printed, tolerated. */
  excepted: Array<Advisory & { exception: Exception }>;
  /** Exceptions that match no advisory now: these fail the build too. */
  stale: Exception[];
  /** Anything wrong with the list or the report itself. */
  problems: string[];
}

const GHSA = /GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}/i;
const FIELDS = ['ghsa', 'package', 'reason', 'removeWhen'] as const;

/** Every advisory in an `npm audit --json` report, once for each package that has it. */
export function advisories(report: unknown): { found: Advisory[]; problems: string[] } {
  const found = new Map<string, Advisory>();
  const problems: string[] = [];
  const vulnerabilities = (report as { vulnerabilities?: unknown } | null)?.vulnerabilities;
  if (!vulnerabilities || typeof vulnerabilities !== 'object') {
    return { found: [], problems: ['the report has no `vulnerabilities` object: not an npm audit report'] };
  }
  for (const [name, entry] of Object.entries(vulnerabilities as Record<string, { via?: unknown[] }>)) {
    // A string in `via` only says which other package passes the advisory on.
    for (const via of entry?.via ?? []) {
      if (!via || typeof via !== 'object') continue;
      const v = via as { name?: string; url?: string; severity?: string; title?: string };
      const ghsa = GHSA.exec(v.url ?? '')?.[0];
      if (!ghsa) {
        problems.push(`${v.name ?? name}: an advisory with no GHSA id (${v.url ?? v.title ?? 'no url'}); it cannot be excepted, fix it`);
        continue;
      }
      // One GHSA can sit in two packages: each is its own finding.
      const advisory = { ghsa: canonical(ghsa), package: v.name ?? name, severity: v.severity ?? 'unknown', title: v.title ?? '' };
      if (!found.has(pair(advisory))) found.set(pair(advisory), advisory);
    }
  }
  return { found: [...found.values()], problems };
}

/** GHSA ids compare in one spelling: `GHSA-` and lower-case groups. */
function canonical(ghsa: string): string {
  return `GHSA${ghsa.slice(4).toLowerCase()}`;
}

/** An advisory and an exception meet on both: the GHSA id and the package. */
function pair(entry: { ghsa: string; package: string }): string {
  return `${canonical(entry.ghsa)} ${entry.package}`;
}

/** What is wrong with the exception list itself. */
export function listProblems(list: unknown): string[] {
  if (!Array.isArray(list)) return ['audit-exceptions.json must be an array'];
  const problems: string[] = [];
  const seen = new Set<string>();
  list.forEach((entry, i) => {
    const e = (entry ?? {}) as Record<string, unknown>;
    const label = typeof e.ghsa === 'string' && e.ghsa ? e.ghsa : `entry ${i + 1}`;
    for (const field of FIELDS) {
      if (typeof e[field] !== 'string' || !(e[field] as string).trim()) {
        problems.push(`${label}: \`${field}\` is missing; every exception names its GHSA id, package, reason and removal condition`);
      }
    }
    if (typeof e.ghsa === 'string' && e.ghsa) {
      if (!new RegExp(`^${GHSA.source}$`, 'i').test(e.ghsa)) problems.push(`${label}: not a GHSA id`);
      const id = pair({ ghsa: e.ghsa, package: typeof e.package === 'string' ? e.package : '' });
      if (seen.has(id)) problems.push(`${label}: listed twice for ${e.package}`);
      seen.add(id);
    }
  });
  return problems;
}

/** The verdict on one report against one exception list. */
export function judge(report: unknown, list: unknown): Verdict {
  const problems = listProblems(list);
  const exceptions = (Array.isArray(list) ? list : []).filter(
    (e): e is Exception => !!e && typeof (e as Exception).ghsa === 'string' && typeof (e as Exception).package === 'string',
  );
  const { found, problems: reportProblems } = advisories(report);
  problems.push(...reportProblems);

  const byPair = new Map(exceptions.map((e) => [pair(e), e] as const));
  const unexcepted: Advisory[] = [];
  const excepted: Verdict['excepted'] = [];
  for (const advisory of found) {
    // An exception is for one package: the same id under another name is news.
    const exception = byPair.get(pair(advisory));
    if (exception) excepted.push({ ...advisory, exception });
    else unexcepted.push(advisory);
  }
  const matched = new Set(excepted.map(pair));
  const stale = exceptions.filter((e) => !matched.has(pair(e)));
  return { ok: !unexcepted.length && !stale.length && !problems.length, unexcepted, excepted, stale, problems };
}

/** The verdict, as the lines CI prints. */
export function describe(verdict: Verdict): string[] {
  const lines: string[] = [];
  for (const a of verdict.excepted) {
    lines.push(`excepted  ${a.ghsa}  ${a.package} (${a.severity}): ${a.exception.reason} Remove when: ${a.exception.removeWhen}`);
  }
  for (const a of verdict.unexcepted) {
    lines.push(`FAIL      ${a.ghsa}  ${a.package} (${a.severity}): ${a.title} https://github.com/advisories/${a.ghsa}`);
  }
  for (const e of verdict.stale) {
    lines.push(`FAIL      ${e.ghsa}  ${e.package}: excepted, but npm audit no longer reports it. Delete it from scripts/audit-exceptions.json.`);
  }
  for (const p of verdict.problems) lines.push(`FAIL      ${p}`);
  lines.push(
    verdict.ok
      ? `npm audit: clean (${verdict.excepted.length} excepted).`
      : `npm audit: ${verdict.unexcepted.length} advisories on no exception, ${verdict.stale.length} stale exceptions, ${verdict.problems.length} problems. Fix the dependency, or see AGENTS.md, "Dependency audit".`,
  );
  return lines;
}

/** `npm audit --json`, parsed; null when the registry gave no report. */
function runAudit(): unknown | null {
  const result = spawnSync('npm', ['audit', '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  try {
    const report = JSON.parse(result.stdout) as { vulnerabilities?: unknown; error?: unknown };
    // A registry failure is JSON too: `{ "error": { ... } }`, no report.
    return report && typeof report.vulnerabilities === 'object' && !report.error ? report : null;
  } catch {
    return null;
  }
}

async function main(): Promise<number> {
  const listPath = fileURLToPath(new URL('./audit-exceptions.json', import.meta.url));
  const list: unknown = JSON.parse(readFileSync(listPath, 'utf8'));

  // `--report <file>` judges a saved report: how the refusals are tried by hand.
  const flag = process.argv.indexOf('--report');
  let report: unknown | null = null;
  if (flag > 0) {
    report = JSON.parse(readFileSync(process.argv[flag + 1] ?? '', 'utf8'));
  } else {
    for (let attempt = 1; attempt <= 3 && report === null; attempt += 1) {
      if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, 10_000 * (attempt - 1)));
      report = runAudit();
    }
    if (report === null) {
      console.error('npm audit gave no report in three tries (registry outage?). Nothing was checked: re-run the job.');
      return 2;
    }
  }
  const verdict = judge(report, list);
  for (const line of describe(verdict)) (verdict.ok ? console.log : console.error)(line);
  return verdict.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(await main());
}
