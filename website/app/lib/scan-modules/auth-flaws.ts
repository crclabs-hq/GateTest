/**
 * authFlaws module (#21) — static detection of common authentication anti-patterns.
 */
import { isTestPath, lineOf, type ModuleContext, type ModuleOutput, type ModuleRunner } from "./types";

const AUTH_SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|java|rs|php)$/i;

const RULES: ReadonlyArray<{ name: string; re: RegExp; message: string }> = [
  { name: "JWT alg:none", re: /algorithms?\s*:\s*\[\s*['"](none|None|NONE)['"]\s*\]/, message: "JWT verify allows alg: none — any attacker can forge tokens" },
  { name: "JWT alg:none option", re: /\balgorithm\s*:\s*['"](none|None|NONE)['"]/, message: "JWT signed with algorithm: none — tokens are unauthenticated" },
  { name: "hardcoded JWT secret", re: /(JWT_SECRET|jwtSecret)\s*[:=]\s*['"`][A-Za-z0-9_\-!@#$%^&*()+=]{6,}['"`]/, message: "JWT secret hardcoded in source — move to env var" },
  { name: "env secret with fallback", re: /process\.env\.(JWT_SECRET|SESSION_SECRET|COOKIE_SECRET|AUTH_SECRET)\s*\|\|\s*['"`][^'"`\n]{3,}['"`]/, message: "env secret has a hardcoded string fallback — strip the fallback, fail fast if unset" },
  { name: "bcrypt low rounds", re: /bcrypt\.(hash|hashSync|genSalt|genSaltSync)\s*\(\s*[^,)]+,\s*(\d+)/, message: "bcrypt with a numeric work factor — verify it's ≥ 10 (modern guidance 12+); see the matched line" },
  { name: "md5 for passwords", re: /createHash\s*\(\s*['"]md5['"]\s*\)[\s\S]{0,80}(password|pwd|passwd)/i, message: "MD5 used for password hashing — switch to bcrypt/argon2/scrypt" },
  { name: "sha1 for passwords", re: /createHash\s*\(\s*['"]sha1['"]\s*\)[\s\S]{0,80}(password|pwd|passwd)/i, message: "SHA-1 used for password hashing — switch to bcrypt/argon2/scrypt" },
  { name: "weak password min length", re: /(password|pwd|passwd)[^,;{}\n]{0,50}length\s*[<>=]=?\s*([0-7])\b/i, message: "password length check < 8 — raise the minimum" },
  { name: "eternal session", re: /maxAge\s*:\s*(31536000000|86400000\s*\*\s*365|Infinity|Number\.MAX)/, message: "session maxAge is a year or more — shorten the TTL" },
  { name: "http-only disabled", re: /httpOnly\s*:\s*false/, message: "cookie httpOnly: false — expose token to JS/XSS" },
  { name: "secure:false in prod-looking cookie", re: /cookie[\s\S]{0,200}secure\s*:\s*false(?![\s\S]{0,200}process\.env\.NODE_ENV)/i, message: "cookie secure: false without a NODE_ENV guard — cookie sent over plain HTTP" },
  { name: "sameSite:none without secure", re: /sameSite\s*:\s*['"]none['"][\s\S]{0,200}secure\s*:\s*false/i, message: "sameSite: none requires secure: true — browsers will reject the cookie" },
];

export const authFlaws: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const files = ctx.fileContents.filter((f) => AUTH_SOURCE_EXT.test(f.path) && !isTestPath(f.path));
  if (files.length === 0) return { checks: 0, issues: 0, details: [], skipped: "no non-test source files to inspect" };

  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  for (const f of files) {
    if (!/jwt|session|bcrypt|scrypt|argon|password|cookie|httpOnly|sameSite|createHash|pbkdf2/i.test(f.content)) continue;
    for (const rule of RULES) {
      checks++;
      const m = rule.re.exec(f.content);
      if (!m) continue;
      if (rule.name === "bcrypt low rounds") {
        const rounds = Number(m[2]);
        if (!Number.isFinite(rounds) || rounds >= 10) continue;
      }
      issues++;
      details.push(`${f.path}:${lineOf(f.content, m.index)}: ${rule.message}`);
    }
  }

  return checks === 0
    ? { checks: 0, issues: 0, details: [], skipped: "no files referenced auth primitives (jwt/session/bcrypt/cookie/password)" }
    : { checks, issues, details };
};
