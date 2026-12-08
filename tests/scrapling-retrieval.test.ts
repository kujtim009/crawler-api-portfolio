import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { scraplingEnabled } from '../src/strategies/scrapling-fetch';

const optionalTest = scraplingEnabled() ? test : test.skip;
optionalTest('Scrapling paginates through the guarded proxy in both display modes, and stops on denial', async () => {
  const fixture = path.resolve(__dirname, '../scripts/test-scrapling-retrieval.cjs');
  await promisify(execFile)(process.execPath, ['-r', 'ts-node/register/transpile-only', fixture], { timeout: 160000 });
}, 170000);

test('requires explicit configuration for the optional Scrapling worker', () => {
  expect(scraplingEnabled()).toBe(process.env.SCRAPLING_ENABLED === 'true');
});
