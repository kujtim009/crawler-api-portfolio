import { config } from '../src/config';

test('explicit datacenter endpoint overrides the optional local proxy manager', () => {
  const saved = process.env.DATACENTER_PROXY_URL;
  const originalHost = config.bpmHost;
  try {
    config.bpmHost = 'proxy.fixture.test';
    process.env.DATACENTER_PROXY_URL = 'https://fixture:password@proxy.example:7000';
    expect(config.proxyDc).toBe(process.env.DATACENTER_PROXY_URL);
    delete process.env.DATACENTER_PROXY_URL;
    expect(config.proxyDc).toBe(`http://${config.bpmHost}:${config.proxyDcPort}`);
    config.bpmHost = '';
    expect(config.proxyDc).toBe('');
  } finally {
    config.bpmHost = originalHost;
    if (saved === undefined) delete process.env.DATACENTER_PROXY_URL;
    else process.env.DATACENTER_PROXY_URL = saved;
  }
});
