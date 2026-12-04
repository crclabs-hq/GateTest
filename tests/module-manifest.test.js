'use strict';

const { describe, test, expect } = require('bun:test');
const manifest = require('../src/core/module-manifest');

describe('src/core/module-manifest', () => {
  test('exports a frozen plain object of module descriptions', () => {
    expect(typeof manifest).toBe('object');
    expect(manifest).not.toBeNull();
    expect(Object.getPrototypeOf(manifest)).toBe(Object.prototype);
    expect(Object.isFrozen(manifest)).toBe(true);
    expect(Object.keys(manifest).length).toBeGreaterThan(0);
  });

  test('rejects mutation, addition, and deletion in strict mode', () => {
    const originalJava = manifest.java;

    expect(() => {
      manifest.java = 'overwritten';
    }).toThrow(TypeError);

    expect(() => {
      manifest.__unexpectedTestModule = 'added';
    }).toThrow(TypeError);

    expect(() => {
      delete manifest.java;
    }).toThrow(TypeError);

    expect(manifest.java).toBe(originalJava);
    expect(Object.prototype.hasOwnProperty.call(manifest, '__unexpectedTestModule')).toBe(false);
  });

  test('every entry has a valid camelCase key and a clean unique single-line description', () => {
    const entries = Object.entries(manifest);
    const seenDescriptions = new Set();

    for (const [key, description] of entries) {
      expect(key).toMatch(/^[a-z][a-zA-Z0-9]*$/);
      expect(typeof description).toBe('string');
      expect(description.length).toBeGreaterThan(0);
      expect(description.trim()).toBe(description);
      expect(description).not.toMatch(/[\r\n]/);
      expect(seenDescriptions.has(description)).toBe(false);
      seenDescriptions.add(description);
    }
  });

  test('includes the java module description covering OWASP Benchmark vulnerability classes', () => {
    expect(typeof manifest.java).toBe('string');
    expect(manifest.java.startsWith('Java Checks — ')).toBe(true);

    const expectedCapabilities = [
      'SQL/LDAP/XPath/CMD injection',
      'XSS',
      'XXE',
      'deserialization',
      'path traversal',
      'weak crypto/hash/random',
      'insecure cookies',
      'trust boundary',
    ];

    for (const capability of expectedCapabilities) {
      expect(manifest.java).toContain(capability);
    }
  });

  test('includes core and language-specific check modules', () => {
    const expectedModules = [
      'syntax',
      'lint',
      'secrets',
      'security',
      'unitTests',
      'python',
      'go',
      'rust',
      'java',
      'ruby',
      'php',
      'csharp',
      'kotlin',
      'swift',
    ];

    for (const name of expectedModules) {
      expect(Object.prototype.hasOwnProperty.call(manifest, name)).toBe(true);
      expect(typeof manifest[name]).toBe('string');
      expect(manifest[name].length).toBeGreaterThan(0);
    }
  });

  test('marks all dormant live penetration-testing probes explicitly', () => {
    const dormantProbes = [
      'liveSqlInjection',
      'liveXss',
      'livePathTraversal',
      'liveAuthBypass',
      'liveIdor',
    ];

    for (const probe of dormantProbes) {
      expect(manifest[probe]).toContain('dormant — not run by any scan');
    }
  });
});
