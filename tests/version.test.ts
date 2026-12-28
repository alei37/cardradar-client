import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareSemver,
  isNewerVersion,
  isValidSha256,
  parseSemver,
  type ParsedSemver,
} from '../packages/shared/src/version.ts';

test('parseSemver parses plain, v-prefixed and prerelease versions', () => {
  assert.deepEqual(parseSemver('1.2.3'), <ParsedSemver>{
    major: 1,
    minor: 2,
    patch: 3,
    prerelease: [],
    raw: '1.2.3',
  });
  assert.deepEqual(parseSemver('v0.0.0'), <ParsedSemver>{
    major: 0,
    minor: 0,
    patch: 0,
    prerelease: [],
    raw: 'v0.0.0',
  });
  assert.deepEqual(parseSemver('0.2.0-beta.1')?.prerelease, ['beta', '1']);
  assert.equal(parseSemver('v1.2.3-alpha')?.major, 1);
  assert.equal(parseSemver('10.20.30')?.minor, 20);
  assert.deepEqual(parseSemver('2.0.0-rc.1.2026')?.prerelease, ['rc', '1', '2026']);
  // 原始字符串保留前缀，便于回显与日志。
  assert.equal(parseSemver('v1.2.3-beta.2')?.raw, 'v1.2.3-beta.2');
});

test('parseSemver rejects malformed versions', () => {
  const invalid = [
    '',
    'v',
    '1',
    '1.2',
    '1.2.3.4',
    '01.2.3',
    '1.02.3',
    '1.2.03',
    '1.2.3-',
    '1.2.3-beta..1',
    '1.2.3-beta.01',
    '1.2.3-',
    '-1.2.3',
    'vv1.2.3',
    'V1.2.3',
    ' 1.2.3',
    '1.2.3 ',
    '1.2.3+build.1',
    'v1.2',
    'a.b.c',
  ];
  for (const input of invalid) {
    assert.equal(parseSemver(input), null, `expected null for ${JSON.stringify(input)}`);
  }
});

test('parseSemver accepts numeric-leading prerelease identifiers', () => {
  assert.deepEqual(parseSemver('1.0.0-0')?.prerelease, ['0']);
  assert.deepEqual(parseSemver('1.0.0-0a')?.prerelease, ['0a']);
  assert.deepEqual(parseSemver('1.0.0-alpha-1')?.prerelease, ['alpha-1']);
});

test('compareSemver orders major, minor and patch numerically', () => {
  assert.equal(compareSemver('1.2.3', '1.2.3'), 0);
  assert.equal(compareSemver('1.2.3', 'v1.2.3'), 0);
  assert.equal(compareSemver('2.0.0', '1.9.9'), 1);
  assert.equal(compareSemver('1.9.9', '2.0.0'), -1);
  assert.equal(compareSemver('1.10.0', '1.9.0'), 1);
  assert.equal(compareSemver('1.2.10', '1.2.9'), 1);
  assert.equal(compareSemver('0.0.1', '0.0.0'), 1);
});

test('compareSemver follows SemVer prerelease precedence rules', () => {
  // 正式版高于同号预发布版。
  assert.equal(compareSemver('1.0.0', '1.0.0-beta.1'), 1);
  assert.equal(compareSemver('1.0.0-beta.1', '1.0.0'), -1);
  // 文档 §11 的经典排序链。
  const chain = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
  ];
  for (let index = 0; index < chain.length - 1; index += 1) {
    const lower = chain[index] as string;
    const higher = chain[index + 1] as string;
    assert.equal(compareSemver(higher, lower), 1, `${higher} should be newer than ${lower}`);
    assert.equal(compareSemver(lower, higher), -1, `${lower} should be older than ${higher}`);
  }
  // 数字段按数值比较，字母段按字典序比较。
  assert.equal(compareSemver('1.0.0-2', '1.0.0-10'), -1);
  assert.equal(compareSemver('1.0.0-alpha', '1.0.0-beta'), -1);
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha'), 1);
  assert.equal(compareSemver('1.0.0-1', '1.0.0-alpha'), -1);
});

test('compareSemver throws on invalid input instead of guessing equality', () => {
  assert.throws(() => compareSemver('1.2', '1.2.0'), TypeError);
  assert.throws(() => compareSemver('1.2.0', 'not-a-version'), TypeError);
});

test('isNewerVersion detects upgrades and ignores unparsable input', () => {
  assert.equal(isNewerVersion('0.2.0', '0.1.9'), true);
  assert.equal(isNewerVersion('0.1.9', '0.2.0'), false);
  assert.equal(isNewerVersion('0.2.0', '0.2.0'), false);
  assert.equal(isNewerVersion('0.2.0', 'v0.2.0'), false);
  assert.equal(isNewerVersion('0.2.0-beta.1', '0.2.0'), false);
  assert.equal(isNewerVersion('0.2.0', '0.2.0-beta.1'), true);
  assert.equal(isNewerVersion('latest', '0.1.0'), false);
  assert.equal(isNewerVersion('0.2.0', 'current'), false);
  assert.equal(isNewerVersion('', ''), false);
});

test('isValidSha256 accepts only 64 hex characters', () => {
  const lower = 'a'.repeat(64);
  const upper = 'A1B2C3D4'.repeat(8);
  assert.equal(isValidSha256(lower), true);
  assert.equal(isValidSha256(upper), true);
  assert.equal(isValidSha256(`${lower.slice(0, 63)}0`), true);
  assert.equal(isValidSha256('a'.repeat(63)), false);
  assert.equal(isValidSha256('a'.repeat(65)), false);
  assert.equal(isValidSha256(lower.slice(0, 63)), false);
  assert.equal(isValidSha256(''), false);
  assert.equal(isValidSha256('g'.repeat(64)), false);
  assert.equal(isValidSha256('sha256:' + lower.slice(0, 57)), false);
  assert.equal(isValidSha256(` ${lower.slice(0, 63)}`), false);
});
