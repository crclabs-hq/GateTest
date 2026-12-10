import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';

// Snapshot the real modules before mocking so they can be restored afterwards:
// bun's mock.module is process-wide and would otherwise leak into other test files.
const mockedPaths = [
  'next/navigation',
  '../app/lib/verified-account',
  '../app/lib/db',
  '../app/lib/scan-history-store.js',
  '../../src/core/presale-audit',
];
const originals: Array<[string, Record<string, unknown>]> = [];
for (const path of mockedPaths) {
  originals.push([path, { ...(await import(path)) }]);
}

const DB = { fake: 'db' };
const sessionAccount = mock();
const getRepoHistory = mock();
const computeBurndown = mock();
const redirect = mock((url: string) => {
  throw new Error('REDIRECT:' + url);
});

mock.module('next/navigation', () => ({ redirect }));
mock.module('../app/lib/verified-account', () => ({ sessionAccount }));
mock.module('../app/lib/db', () => ({ getDb: () => DB }));
mock.module('../app/lib/scan-history-store.js', () => ({ getRepoHistory }));
mock.module('../../src/core/presale-audit', () => ({ computeBurndown }));

const page = await import('../app/account/presale/page');
const parts = await import('../app/components/panel/PanelParts');
const PresalePage = page.default;

afterAll(() => {
  for (const [path, original] of originals) {
    mock.module(path, () => original);
  }
});

// The page is an async server component, so its returned element tree is inspected directly.
function findAll(node: any, type: unknown): any[] {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, type));
  if (!node || typeof node !== 'object' || !node.props) return [];
  const own = node.type === type ? [node] : [];
  return own.concat(findAll(node.props.children, type));
}

function textOf(node: any): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (!node || typeof node !== 'object' || !node.props) return '';
  return textOf(node.props.children);
}

const REPO = 'https://github.com/acme/widgets';
const render = (params: { repo?: string } = { repo: REPO }) =>
  PresalePage({ searchParams: Promise.resolve(params) });

function rescan(n: number, critical: number | null, high: number | null, delta: number | null, status = 'CHECKED') {
  return { rescan: n, scannedAt: '2026-03-0' + n + 'T10:20:30.000Z', critical, high, delta, status };
}

function burndown(rescans: ReturnType<typeof rescan>[], checkedCount = rescans.length) {
  return { status: 'CHECKED', rescans, checkedCount, trend: 'down', cleared: false };
}

function stateCard(tree: unknown) {
  const cards = findAll(tree, parts.StateCard);
  expect(cards).toHaveLength(1);
  return cards[0];
}

beforeEach(() => {
  sessionAccount.mockReset();
  getRepoHistory.mockReset();
  computeBurndown.mockReset();
  redirect.mockClear();
  sessionAccount.mockResolvedValue({ state: 'verified', login: 'founder' });
  getRepoHistory.mockResolvedValue([]);
  computeBurndown.mockReturnValue(burndown([rescan(1, 2, 5, null)]));
});

describe('presale page metadata', () => {
  test('is kept out of search indexes and has a canonical path', () => {
    expect(page.metadata.robots).toEqual({ index: false, follow: false });
    expect(String(page.metadata.alternates?.canonical)).toContain('/account/presale');
    expect(page.dynamic).toBe('force-dynamic');
  });
});

describe('presale page access', () => {
  test('redirects a signed-out visitor to login without reading history', async () => {
    sessionAccount.mockResolvedValue({ state: 'signed_out' });

    await expect(render()).rejects.toThrow('REDIRECT:/login?next=%2Faccount%2Fpresale');
    expect(getRepoHistory).not.toHaveBeenCalled();
  });

  test.each([
    { state: 'unverified', login: 'founder' },
    { state: 'verified', login: '' },
  ])('asks for verification and reads nothing for %o', async (account) => {
    sessionAccount.mockResolvedValue(account);

    const card = stateCard(await render());

    expect(card.props.kind).toBe('unverified');
    expect(getRepoHistory).not.toHaveBeenCalled();
  });

  test('asks for a repository when none is named', async () => {
    const card = stateCard(await render({}));

    expect(card.props.kind).toBe('empty');
    expect(card.props.title).toBe('Name the repository');
    expect(getRepoHistory).not.toHaveBeenCalled();
  });
});

describe('presale page history loading', () => {
  test('reads history scoped to the signed-in tenant and maps rows for the burn-down', async () => {
    getRepoHistory.mockResolvedValue([
      { scanned_at: '2026-03-01T00:00:00Z', critical: 3, high: 7, extra: 'ignored' },
      { scanned_at: '2026-03-02T00:00:00Z' },
    ]);

    await render();

    expect(getRepoHistory).toHaveBeenCalledWith(DB, REPO, 100, { tenantId: 'founder' });
    expect(computeBurndown.mock.calls[0][0]).toStrictEqual([
      { scannedAt: '2026-03-01T00:00:00Z', critical: 3, high: 7 },
      { scannedAt: '2026-03-02T00:00:00Z', critical: undefined, high: undefined },
    ]);
  });

  test('shows an error state, without leaking the message, when history fails to load', async () => {
    getRepoHistory.mockRejectedValue(new Error('connection refused'));

    const tree = await render();
    const card = stateCard(tree);

    expect(card.props.kind).toBe('error');
    expect(textOf(tree)).not.toContain('connection refused');
    expect(findAll(tree, parts.FigurePlate)).toHaveLength(0);
  });

  test('shows the burn-down reason when it is not checked', async () => {
    computeBurndown.mockReturnValue({ status: 'NOT_CHECKED', rescans: [], checkedCount: 0, trend: 'unknown', cleared: false, reason: 'Only one scan stored.' });

    const card = stateCard(await render());

    expect(card.props.kind).toBe('notChecked');
    expect(textOf(card)).toContain('Only one scan stored. Rescan with the pack to start the trend.');
  });

  test('falls back to a default reason when none is given', async () => {
    computeBurndown.mockReturnValue({ status: 'NOT_CHECKED', rescans: [], checkedCount: 0, trend: 'unknown', cleared: false });

    const card = stateCard(await render());

    expect(textOf(card)).toContain('Not enough stored rescans.');
  });
});

describe('presale page burn-down', () => {
  test('takes current figures from the latest checked rescan', async () => {
    computeBurndown.mockReturnValue(
      burndown([rescan(1, 4, 9, null), rescan(2, 0, 3, -10), rescan(3, null, null, null, 'NOT_CHECKED')], 2),
    );

    const [plate] = findAll(await render(), parts.FigurePlate);

    expect(plate.props.figures).toEqual([
      { label: 'Critical now', value: 0, found: false },
      { label: 'High now', value: 3, found: true },
      { label: 'Rescans checked', value: 2, note: 'trend: down' },
    ]);
  });

  test('reports null, not zero, when no rescan was checked', async () => {
    computeBurndown.mockReturnValue(burndown([rescan(1, null, null, null, 'NOT_CHECKED')], 0));

    const [plate] = findAll(await render(), parts.FigurePlate);

    expect(plate.props.figures[0].value).toBeNull();
    expect(plate.props.figures[1].value).toBeNull();
  });

  test('renders one row per rescan in order, with dates, signed changes and unchecked counts', async () => {
    computeBurndown.mockReturnValue(
      burndown([
        rescan(1, 4, 9, null),
        rescan(2, 6, 9, 2),
        rescan(3, 1, 2, -12),
        rescan(4, 1, 2, 0),
        rescan(5, null, null, null, 'NOT_CHECKED'),
      ], 4),
    );

    const tree = await render();
    const [body] = findAll(tree, 'tbody');
    const rows = findAll(body, 'tr').map((row) =>
      [...findAll(row, 'th'), ...findAll(row, 'td')].map(textOf),
    );

    expect(rows).toEqual([
      ['1', '2026-03-01', '4', '9', '—'],
      ['2', '2026-03-02', '6', '9', '+2'],
      ['3', '2026-03-03', '1', '2', '-12'],
      ['4', '2026-03-04', '1', '2', '0'],
      ['5', '2026-03-05', 'Not checked', 'Not checked', '—'],
    ]);
    expect(textOf(findAll(tree, 'caption')[0])).toBe('Remediation burn-down for ' + REPO);
  });
});
