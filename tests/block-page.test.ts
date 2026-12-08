import { isImpervaBlockPage } from '../src/services/block-page';
import { detectChallenge } from '../src/services/challenge-detector';
import { isSuccessfulHtml } from '../src/services/result-normalizer';
import { StrategyResult } from '../src/types';

export const denial = '<html><head><script src="/_Incapsula_Resource?token=fixture"></script></head><body>'
  + '<iframe id="main-iframe" src="/_Incapsula_Resource?code=23&amp;incident_id=fixture-123" width="100%" height="100%">'
  + 'Request unsuccessful. Incapsula incident ID: fixture-123</iframe></body></html>';

test('the observed HTTP 200 denial wrapper is not successful content', () => {
  const result: StrategyResult = { success: true, statusCode: 200, headers: { 'content-type': 'text/html' },
    body: Buffer.from(denial), finalUrl: 'https://fixture.invalid', timings: { dns: 0, connect: 0, ttfb: 0, download: 0, total: 1 } };
  expect(isSuccessfulHtml(result)).toBe(false);
  expect(detectChallenge(result)).toMatchObject({ isChallenge: true, provider: 'Imperva/Incapsula', type: 'waf_block' });
});

test.each([
  '<form><script src="/_Incapsula_Resource?token=normal"></script><input name="search"></form>',
  '<article>Request unsuccessful. Incapsula incident ID: example</article>',
  '<!--' + denial + '--><main>Actual records</main>',
  denial.replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  denial.replace('incident_id=', 'normal_parameter='),
  denial.replace('Request unsuccessful. Incapsula incident ID:', 'Embedded public content'),
])('normal protection resources and documentation are not denial pages (%#)', html => {
  expect(isImpervaBlockPage(html)).toBe(false);
});

test('single-quoted and unquoted iframe attributes are recognized', () => {
  expect(isImpervaBlockPage(denial.replaceAll('"', "'"))).toBe(true);
  expect(isImpervaBlockPage(denial.replaceAll('"', ''))).toBe(true);
});
