/**
 * 严格语义版本（SemVer 2.0）工具。
 *
 * 约定（便于发布清单校验）：
 * - 仅接受可选 `v` 前缀 + `major.minor.patch` + 可选预发布段，例如
 *   `0.2.0`、`v1.2.3`、`0.2.0-beta.1`。
 * - 拒绝构建元数据（`+build`）：本工具的返回结构不含该字段，接受即等于静默丢弃信息。
 * - 拒绝前导零、空段、多段后缀等非法写法。
 */

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  raw: string;
}

const IDENTIFIER = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER_PATTERN = new RegExp(
  `^v?(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?$`,
);

const SHA256_PATTERN = /^[0-9a-fA-F]{64}$/;

/** 解析语义版本字符串；非法输入返回 `null`。 */
export function parseSemver(input: string): ParsedSemver | null {
  if (typeof input !== 'string') return null;

  const match = SEMVER_PATTERN.exec(input);
  if (!match) return null;

  const prerelease = match[4];
  return {
    major: Number(match[1] ?? ''),
    minor: Number(match[2] ?? ''),
    patch: Number(match[3] ?? ''),
    prerelease: prerelease === undefined ? [] : prerelease.split('.'),
    raw: input,
  };
}

function isNumericIdentifier(identifier: string): boolean {
  return /^\d+$/.test(identifier);
}

/** SemVer 2.0 §11：预发布段逐段比较，数字段按数值、字母段按 ASCII 字典序。 */
function comparePrerelease(left: string[], right: string[]): -1 | 0 | 1 {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;

  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index];
    const b = right[index];
    // 一方前缀即另一方全部时，段数少的一侧更小。
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;

    const aIsNumeric = isNumericIdentifier(a);
    const bIsNumeric = isNumericIdentifier(b);
    if (aIsNumeric && bIsNumeric) {
      return Number(a) < Number(b) ? -1 : 1;
    }
    // 数字标识符的优先级低于字母标识符。
    if (aIsNumeric) return -1;
    if (bIsNumeric) return 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

/**
 * 比较两个语义版本。
 *
 * @throws {TypeError} 任一输入不是合法语义版本时抛出，避免把解析失败误判为“相等”。
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (left === null) throw new TypeError(`Invalid semantic version: ${String(a)}`);
  if (right === null) throw new TypeError(`Invalid semantic version: ${String(b)}`);

  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

/** `latest` 是否严格新于 `current`；任一解析失败返回 `false`。 */
export function isNewerVersion(latest: string, current: string): boolean {
  const next = parseSemver(latest);
  const now = parseSemver(current);
  if (next === null || now === null) return false;
  return compareSemver(latest, current) > 0;
}

/** 是否为合法 SHA-256 十六进制摘要（64 位，大小写均可）。 */
export function isValidSha256(value: string): boolean {
  if (typeof value !== 'string') return false;
  return SHA256_PATTERN.test(value);
}
