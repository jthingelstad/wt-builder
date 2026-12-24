/**
 * The dependency audit fails the build (scripts/audit.ts).
 *
 * CI ran `npm audit` under `continue-on-error` until 2026-12-24, so a high
 * advisory failed quietly on every run. These pin the refusals: an advisory on
 * no exception fails, an exception covers only the advisory it names, and an
 * exception that is incomplete or no longer needed fails too. The report is
 * the real one from that day, before the `overrides` in package.json fixed it:
 * nine advisories in domutils and css-what.
 */

import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { advisories, judge, listProblems, type Exception } from '../scripts/audit.ts';

const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const read = (rel: string): unknown => JSON.parse(readFileSync(path(rel), 'utf8'));

const report = read('../fixtures/npm-audit-2026-12-24.json');
const clean = { auditReportVersion: 2, vulnerabilities: {}, metadata: {} };

const DOMUTILS = [
  'GHSA-42h4-gpjh-8xhf', 'GHSA-qx47-vpjg-465w', 'GHSA-f3vc-4w2g-4762',
  'GHSA-5pwf-qwq7-cwxj', 'GHSA-pvqx-4ghw-x6gp', 'GHSA-67qx-9g9r-35qr',
];
const CSS_WHAT = ['GHSA-4x64-245j-54h4', 'GHSA-2xp8-p559-r942', 'GHSA-9j36-46c5-8qff'];

const except = (ghsa: string, pkg: string): Exception => ({
  ghsa, package: pkg, reason: 'Build-time only, never parses untrusted markup.', removeWhen: `${pkg} ships the fix`,
});

describe('reading an npm audit report', () => {
  it('finds each advisory once, under the package that has it', () => {
    const { found, problems } = advisories(report);
    expect(problems).toEqual([]);
    expect(found.map((a) => a.ghsa).sort()).toEqual([...DOMUTILS, ...CSS_WHAT].sort());
    expect(found.find((a) => a.ghsa === 'GHSA-42h4-gpjh-8xhf')).toMatchObject({ package: 'domutils', severity: 'high' });
    expect(found.find((a) => a.ghsa === 'GHSA-4x64-245j-54h4')).toMatchObject({ package: 'css-what', severity: 'moderate' });
  });

  it('refuses something that is not a report, such as a registry error', () => {
    expect(judge({ error: { code: 'E503', summary: 'Service Unavailable' } }, []).ok).toBe(false);
    expect(judge(null, []).ok).toBe(false);
  });

  it('refuses an advisory it cannot name', () => {
    const odd = { vulnerabilities: { left: { via: [{ name: 'left', title: 'Something', url: 'https://example.com/1', severity: 'low' }] } } };
    const verdict = judge(odd, []);
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join('\n')).toContain('no GHSA id');
  });
});

describe('the verdict', () => {
  it('passes a clean report with an empty list', () => {
    expect(judge(clean, [])).toMatchObject({ ok: true, unexcepted: [], stale: [], problems: [] });
  });

  it('fails every advisory that is on no exception, moderate ones included', () => {
    const verdict = judge(report, []);
    expect(verdict.ok).toBe(false);
    expect(verdict.unexcepted).toHaveLength(9);
    expect(verdict.unexcepted.some((a) => a.severity === 'moderate')).toBe(true);
  });

  it('an exception covers the advisory it names and nothing else', () => {
    const list = DOMUTILS.map((id) => except(id, 'domutils'));
    const verdict = judge(report, list);
    expect(verdict.excepted.map((a) => a.ghsa).sort()).toEqual([...DOMUTILS].sort());
    // css-what is on no exception, so the build still fails.
    expect(verdict.ok).toBe(false);
    expect(verdict.unexcepted.map((a) => a.ghsa).sort()).toEqual([...CSS_WHAT].sort());
  });

  it('passes only when every advisory is excepted', () => {
    const list = [...DOMUTILS.map((id) => except(id, 'domutils')), ...CSS_WHAT.map((id) => except(id, 'css-what'))];
    expect(judge(report, list).ok).toBe(true);
  });

  it('an exception does not follow its id to another package', () => {
    const list = [...DOMUTILS.map((id) => except(id, 'left-pad')), ...CSS_WHAT.map((id) => except(id, 'css-what'))];
    const verdict = judge(report, list);
    expect(verdict.ok).toBe(false);
    expect(verdict.unexcepted).toHaveLength(6);
  });

  it('one GHSA in two packages is two findings: excepting the first leaves the second', () => {
    const via = (name: string) => ({ name, title: 'Shared flaw', url: 'https://github.com/advisories/GHSA-42h4-gpjh-8xhf', severity: 'high' });
    const both = { vulnerabilities: { domutils: { via: [via('domutils')] }, domhandler: { via: [via('domhandler')] } } };
    expect(advisories(both).found.map((a) => a.package).sort()).toEqual(['domhandler', 'domutils']);
    const verdict = judge(both, [except('GHSA-42h4-gpjh-8xhf', 'domutils')]);
    expect(verdict.ok).toBe(false);
    expect(verdict.unexcepted.map((a) => a.package)).toEqual(['domhandler']);
    const each = [except('GHSA-42h4-gpjh-8xhf', 'domutils'), except('GHSA-42h4-gpjh-8xhf', 'domhandler')];
    expect(listProblems(each)).toEqual([]);
    expect(judge(both, each).ok).toBe(true);
    // With one of the two fixed, its exception is stale on its own.
    const one = { vulnerabilities: { domutils: { via: [via('domutils')] } } };
    expect(judge(one, each).stale.map((e) => e.package)).toEqual(['domhandler']);
  });

  it('fails an exception nothing matches any more: the fix shipped, delete it', () => {
    const verdict = judge(clean, [except('GHSA-42h4-gpjh-8xhf', 'domutils')]);
    expect(verdict.ok).toBe(false);
    expect(verdict.stale.map((e) => e.ghsa)).toEqual(['GHSA-42h4-gpjh-8xhf']);
  });
});

describe('the exception list', () => {
  it('needs the GHSA id, the package, the reason and the removal condition', () => {
    for (const field of ['ghsa', 'package', 'reason', 'removeWhen'] as const) {
      const entry: Record<string, string> = { ...except('GHSA-42h4-gpjh-8xhf', 'domutils') };
      delete entry[field];
      expect(listProblems([entry]).join('\n'), field).toContain(`\`${field}\` is missing`);
    }
    expect(listProblems([{ ...except('GHSA-42h4-gpjh-8xhf', 'domutils'), removeWhen: '  ' }])).toHaveLength(1);
  });

  it('refuses a made-up id, a repeat, and anything that is not a list', () => {
    expect(listProblems([except('CVE-2026-1', 'domutils')]).join('\n')).toContain('not a GHSA id');
    const twice = [except('GHSA-42h4-gpjh-8xhf', 'domutils'), except('ghsa-42h4-gpjh-8xhf', 'domutils')];
    expect(listProblems(twice).join('\n')).toContain('listed twice');
    expect(listProblems({})).toHaveLength(1);
  });

  it('a malformed exception fails the build even when it would match', () => {
    const list = [...DOMUTILS, ...CSS_WHAT].map((id) => ({ ghsa: id, package: CSS_WHAT.includes(id) ? 'css-what' : 'domutils', reason: 'ok' }));
    const verdict = judge(report, list);
    expect(verdict.unexcepted).toEqual([]);
    expect(verdict.ok).toBe(false);
  });

  it('the committed list is well formed, and short', () => {
    const list = read('../scripts/audit-exceptions.json') as unknown[];
    expect(listProblems(list)).toEqual([]);
    expect(list.length).toBeLessThanOrEqual(5);
  });
});

describe('npm run audit:ci, as a script', () => {
  const run = (reportPath: string) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'scripts/audit.ts', '--report', reportPath], {
      cwd: path('..'), encoding: 'utf8', timeout: 20_000,
    });

  it('exits 1 on the 2026-12-24 report and names each advisory', () => {
    const result = run(path('../fixtures/npm-audit-2026-12-24.json'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('GHSA-42h4-gpjh-8xhf');
    expect(result.stderr).toContain('GHSA-4x64-245j-54h4');
  });
});
