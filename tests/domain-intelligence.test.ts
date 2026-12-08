import { getDomainIntel } from '../src/services/domain-intelligence';
import { getPool } from '../src/services/database';

jest.mock('../src/services/database', () => ({ getPool: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { error: jest.fn() }, errMsg: String }));

const ago = (hours: number) => new Date(Date.now() - hours * 3600000).toISOString();

test.each([
  ['successful recovery', ago(2), ago(1), false, 'http_fetch'],
  ['expired failures with a refreshed record', ago(48), null, false, null],
  ['recent failures after success', ago(1), ago(2), true, null],
  ['recent failures without success', ago(1), null, true, null],
  ['no failure timestamp', null, ago(1), false, 'http_fetch'],
] as const)('%s', async (name, lastFail, lastSuccess, failing, best) => {
  const query = jest.fn()
    .mockResolvedValueOnce({ rows: [{ domain: name, strategy: 'http_fetch', success_count: 1, fail_count: 3,
      challenge_count: 0, last_success_at: lastSuccess, last_fail_at: lastFail, last_status_code: 200,
      avg_latency_ms: 100, antibot_provider: null, updated_at: ago(0) }] })
    .mockResolvedValueOnce({ rows: [] });
  (getPool as jest.Mock).mockReturnValue({ query });
  const intel = await getDomainIntel(name);
  expect(query).toHaveBeenCalledTimes(2);
  expect(intel.failingStrategies.has('http_fetch')).toBe(failing);
  expect(intel.bestStrategy).toBe(best);
});
