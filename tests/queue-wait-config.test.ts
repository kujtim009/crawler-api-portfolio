import { queueWaitTimeoutMs } from '../src/services/distributed';

describe('short queue configuration', () => {
  const original = process.env.FGX_QUEUE_WAIT_TIMEOUT_MS;
  afterAll(() => {
    if (original === undefined) delete process.env.FGX_QUEUE_WAIT_TIMEOUT_MS;
    else process.env.FGX_QUEUE_WAIT_TIMEOUT_MS = original;
  });
  test.each(['', 'invalid', 'Infinity', '-1', '0'])('invalid value %s retains the short default', value => {
    process.env.FGX_QUEUE_WAIT_TIMEOUT_MS=value;
    expect(queueWaitTimeoutMs()).toBe(10000);
  });
  test('integer milliseconds are bounded before persistence into SQL settings', () => {
    process.env.FGX_QUEUE_WAIT_TIMEOUT_MS='25.8'; expect(queueWaitTimeoutMs()).toBe(25);
    process.env.FGX_QUEUE_WAIT_TIMEOUT_MS='999999'; expect(queueWaitTimeoutMs()).toBe(60000);
  });
});
