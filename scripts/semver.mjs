const STRICT_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export function parseStrictSemver(version) {
  if (typeof version !== 'string' || !STRICT_SEMVER_RE.test(version)) return null;
  const rawParts = version.split('.');
  const parsed = rawParts.map(Number);
  if (parsed.some((n, i) => !Number.isSafeInteger(n) || String(n) !== rawParts[i])) return null;
  return parsed;
}

export const isStrictSemver = version => parseStrictSemver(version) !== null;

export function compareSemver(a, b) {
  const pa = parseStrictSemver(a);
  const pb = parseStrictSemver(b);
  if (!pa) throw new Error(`Invalid strict X.Y.Z semver: ${JSON.stringify(a)}`);
  if (!pb) throw new Error(`Invalid strict X.Y.Z semver: ${JSON.stringify(b)}`);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}
