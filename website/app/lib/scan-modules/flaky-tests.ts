/**
 * flakyTests module (#22) — static detection of test-suite flakiness anti-patterns.
 */
import { SOURCE_EXT, lineOf, type ModuleContext, type ModuleOutput, type ModuleRunner } from "./types";

const FLAKY_TEST_PATH_RE = /(^|\/)(test|tests|__tests__|spec|e2e)(\/|$)|\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/i;

const RULES: ReadonlyArray<{ re: RegExp; message: string; unless?: RegExp; all?: boolean }> = [
  { re: /\b(it|test|describe)\.only\s*\(/, message: ".only() focus left in source — rest of the suite is silently skipped on CI", all: true },
  { re: /\bf(describe|it)\s*\(/, message: "fdescribe / fit focus left in source — skips the rest of the suite", all: true },
  { re: /\b(it|test|describe)\.skip\s*\(/, message: ".skip left in source — flag the reason or delete the test", all: true },
  { re: /\b(xit|xdescribe|xtest)\s*\(/, message: "xit / xdescribe left in source — silently disabled test", all: true },
  { re: /\bsetTimeout\s*\(/, message: "setTimeout inside a test — timing-dependent, use fake timers (vi.useFakeTimers / jest.useFakeTimers)", unless: /(jest|vi|sinon)\.useFakeTimers/ },
  { re: /\bsetInterval\s*\(/, message: "setInterval inside a test — timing-dependent, use fake timers", unless: /(jest|vi|sinon)\.useFakeTimers/ },
  { re: /\bDate\.now\s*\(/, message: "Date.now() in a test without a mock — switch to fake timers or inject a clock", unless: /(Date\.now\s*=\s*|spyOn\s*\([^)]*,\s*['"]now['"]\)|vi\.setSystemTime|jest\.setSystemTime|MockDate)/ },
  { re: /new\s+Date\s*\(\s*\)/, message: "new Date() in a test without a mock — fix the clock (vi.setSystemTime)", unless: /(vi\.setSystemTime|jest\.setSystemTime|MockDate|useFakeTimers)/ },
  { re: /\bMath\.random\s*\(/, message: "Math.random() in a test without seeding — use a seeded PRNG or stub", unless: /(seedrandom|spyOn\s*\(\s*Math\s*,\s*['"]random['"]\)|Math\.random\s*=)/ },
  { re: /await\s+new\s+Promise\s*\(\s*(?:r|res|resolve)\s*=>\s*setTimeout\s*\(\s*\w+\s*,\s*\d+\s*\)\s*\)/, message: "hand-rolled await sleep(...) — flaky under CI load, use event-driven waits", all: true },
  { re: /\bfetch\s*\(\s*['"]https?:\/\//, message: "fetch() against a real URL in a test — stub with msw / nock / vi.mock", unless: /(msw|nock|vi\.mock|jest\.mock|mockFetch|fetchMock)/, all: true },
  { re: /^(?!.*\bawait\b).*\bexpect\s*\(\s*\w+\s*\(\s*[^)]*\)\s*\)\s*\.\s*(resolves|rejects|toResolve|toReject)\b/m, message: "expect(...).resolves/.rejects without await — assertion fires asynchronously and can silently pass", all: true },
];

export const flakyTests: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const testFiles = ctx.fileContents.filter((f) => SOURCE_EXT.test(f.path) && FLAKY_TEST_PATH_RE.test(f.path));
  if (testFiles.length === 0) return { checks: 0, issues: 0, details: [], skipped: "no test files found" };

  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  for (const f of testFiles) {
    for (const rule of RULES) {
      checks++;
      if (rule.unless?.test(f.content)) continue;
      if (rule.all) {
        const re = new RegExp(rule.re.source, rule.re.flags.includes("g") ? rule.re.flags : rule.re.flags + "g");
        let match: RegExpExecArray | null;
        while ((match = re.exec(f.content)) !== null) {
          issues++;
          details.push(`${f.path}:${lineOf(f.content, match.index)}: ${rule.message}`);
          if (details.length > 500) break;
          if (match.index === re.lastIndex) re.lastIndex++;
        }
      } else {
        const m = rule.re.exec(f.content);
        if (m) { issues++; details.push(`${f.path}:${lineOf(f.content, m.index)}: ${rule.message}`); }
      }
    }
  }
  return { checks, issues, details };
};
