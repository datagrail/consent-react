import { categoryDecisionTs } from '../../src/universal/decisionTs';

describe('categoryDecisionTs (TRUST-3364)', () => {
  const NOW = 1_790_000_000;
  const UPDATED_AT = NOW - 10;
  const updatedAt = new Date(UPDATED_AT * 1000).toISOString();
  let nowSpy: jest.SpyInstance<number, []>;

  beforeEach(() => {
    nowSpy = jest.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
  });

  afterEach(() => {
    nowSpy.mockRestore();
  });

  const record = (
    decisionTsByCategory: Record<string, unknown> | null | undefined,
    cookieOptions: Record<string, boolean> = { a: true, b: false },
  ) => ({ updatedAt, decisionTsByCategory, consentPreferences: { cookieOptions } });

  it('is the latest category time, floored to whole seconds', () => {
    expect(categoryDecisionTs(record({ a: NOW - 100, b: NOW - 50.9 }))).toBe(NOW - 51);
  });

  it.each([
    ['no map (older edge)', undefined],
    ['a null map', null],
    ['a map missing a category', { a: NOW - 100 }],
    ['a non-number', { a: NOW - 100, b: 'soon' }],
    ['a negative time', { a: NOW - 100, b: -1 }],
    ['a non-finite time', { a: NOW - 100, b: Infinity }],
  ])('falls back to updated_at for %s', (_label, map) => {
    expect(categoryDecisionTs(record(map))).toBe(UPDATED_AT);
  });

  it('falls back to updated_at for a record with no category', () => {
    expect(categoryDecisionTs(record({ a: NOW - 100 }, {}))).toBe(UPDATED_AT);
  });

  it('is unknown beyond the future tolerance (e.g. milliseconds), as updated_at would be', () => {
    expect(categoryDecisionTs(record({ a: NOW * 1000, b: NOW }))).toBeNull();
  });
});
