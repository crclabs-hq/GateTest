import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { NextRequest } from 'next/server';
import { scoreToGrade } from '../app/lib/badge-svg';

interface Verdict {
  state: string;
  text: string;
  bg: string;
  score?: number;
}

// Copy the real modules first: bun's module mocks are process-wide, so they are put back afterwards.
const realDb = { ...require('../app/lib/db') };
const realVerdict = { ...require('../app/lib/badge-verdict.js') };

const sql = { fake: 'sql' };
const notPublic: Verdict = { state: 'not_public', text: 'not public', bg: '#999999' };

const getDb = mock((): unknown => sql);
const loadBadgeVerdict = mock(async (_sql: unknown, _owner: string, _repo: string): Promise<Verdict> => notPublic);
const notPublicVerdict = mock((): Verdict => notPublic);

mock.module('../app/lib/db', () => ({ ...realDb, getDb }));
mock.module('../app/lib/badge-verdict.js', () => ({ ...realVerdict, loadBadgeVerdict, notPublicVerdict }));

const { GET, dynamic } = await import('../app/api/badge/[repo]/route');

afterAll(() => {
  mock.module('../app/lib/db', () => realDb);
  mock.module('../app/lib/badge-verdict.js', () => realVerdict);
});

beforeEach(() => {
  getDb.mockReset();
  getDb.mockImplementation(() => sql);
  loadBadgeVerdict.mockReset();
  loadBadgeVerdict.mockImplementation(async () => notPublic);
  notPublicVerdict.mockClear();
});

async function badge(repo?: string) {
  const url = new URL('http://localhost/api/badge/x');
  if (repo !== undefined) url.searchParams.set('repo', repo);
  const res = await GET(new NextRequest(url));
  const svg = await res.text();
  const label = svg.match(/aria-label="([^"]*)"/)?.[1];
  return { res, svg, label };
}

describe('GET /api/badge/[repo]', () => {
  test('is rendered dynamically', () => {
    expect(dynamic).toBe('force-dynamic');
  });

  describe('without a repo', () => {
    for (const [name, repo] of [['missing', undefined], ['empty', '']] as const) {
      test(`draws an uncached "no repo" badge when the parameter is ${name}`, async () => {
        const { res, label } = await badge(repo);

        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type')).toBe('image/svg+xml');
        expect(res.headers.get('Cache-Control')).toBe('no-cache, no-store, must-revalidate');
        expect(label).toBe('GateTest: no repo');
        expect(getDb).not.toHaveBeenCalled();
        expect(loadBadgeVerdict).not.toHaveBeenCalled();
      });
    }

    test('sizes the badge from the label and value lengths', async () => {
      const { svg } = await badge();
      const width = Number(svg.match(/<svg[^>]* width="([\d.]+)"/)?.[1]);

      // (8 * 6.8 + 12) + (7 * 7.5 + 14)
      expect(width).toBeCloseTo(132.9, 5);
    });
  });

  describe('verdict lookup', () => {
    test('passes the database, owner and name to the verdict loader', async () => {
      await badge('octo/widgets');

      expect(loadBadgeVerdict).toHaveBeenCalledTimes(1);
      expect(loadBadgeVerdict).toHaveBeenCalledWith(sql, 'octo', 'widgets');
    });

    for (const repo of ['widgets', 'octo/widgets/extra']) {
      test(`treats "${repo}" as not public without querying`, async () => {
        const { res, label } = await badge(repo);

        expect(label).toBe('GateTest: not public');
        expect(res.headers.get('Cache-Control')).toBe('public, max-age=60, s-maxage=60');
        expect(loadBadgeVerdict).not.toHaveBeenCalled();
        expect(getDb).not.toHaveBeenCalled();
      });
    }

    test('still serves an image when the verdict loader rejects', async () => {
      loadBadgeVerdict.mockImplementation(async () => {
        throw new Error('query failed');
      });

      const { res, svg, label } = await badge('octo/widgets');

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('image/svg+xml');
      expect(label).toBe('GateTest: not public');
      expect(svg).not.toContain('query failed');
    });

    test('still serves an image when the database is unavailable', async () => {
      getDb.mockImplementation(() => {
        throw new Error('no database');
      });

      const { res, label } = await badge('octo/widgets');

      expect(res.status).toBe(200);
      expect(label).toBe('GateTest: not public');
      expect(loadBadgeVerdict).not.toHaveBeenCalled();
    });
  });

  describe('drawing the verdict', () => {
    const graded = [
      { state: 'passed', text: 'passed', bg: '#11aa11', score: 96 },
      { state: 'advisory', text: 'advisory', bg: '#ccaa00', score: 72 },
      { state: 'blocked', text: 'blocked', bg: '#cc2222', score: 31 },
      { state: 'blocked', text: 'blocked', bg: '#cc2222', score: 0 },
    ];

    for (const verdict of graded) {
      test(`adds the grade and score for ${verdict.state} at ${verdict.score}`, async () => {
        loadBadgeVerdict.mockImplementation(async () => verdict);

        const { res, svg, label } = await badge('octo/widgets');
        const { letter } = scoreToGrade(verdict.score);

        expect(label).toBe(`GateTest: ${verdict.text} ${letter} (${verdict.score})`);
        expect(svg).toContain(`height="20" fill="${verdict.bg}"`);
        expect(res.headers.get('Cache-Control')).toBe('public, max-age=60, s-maxage=60');
      });
    }

    for (const state of ['not_checked', 'not_public']) {
      test(`never shows a grade or score for ${state}, even if a score is present`, async () => {
        const text = state === 'not_checked' ? 'NOT CHECKED' : 'not public';
        loadBadgeVerdict.mockImplementation(async () => ({ state, text, bg: '#777777', score: 100 }));

        const { svg, label } = await badge('octo/widgets');

        expect(label).toBe(`GateTest: ${text}`);
        expect(svg).not.toContain('(100)');
      });
    }

    test('shows only the verdict text when a gradable state has no score', async () => {
      loadBadgeVerdict.mockImplementation(async () => ({ state: 'passed', text: 'passed', bg: '#11aa11' }));

      const { label } = await badge('octo/widgets');

      expect(label).toBe('GateTest: passed');
    });

    test('does not reflect the requested repository into the SVG', async () => {
      const { svg } = await badge('<script>/alert');

      expect(svg).not.toContain('<script>');
      expect(svg).not.toContain('alert');
    });
  });
});
