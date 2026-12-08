import { readPageContent, readReadyPageContent, waitForPageContent } from '../src/services/page-readiness';
import { FetchRequest } from '../src/types';

const request = (ms = 2000): FetchRequest => ({ url: 'https://example.com', deadlineAt: Date.now() + ms });
const navigationError = () => new Error('Execution context was destroyed, most likely because of a navigation.');

test('final capture waits for document parsing even when a result container already exists', async () => {
  let parsed = false;
  const page = { evaluate: jest.fn(async () => parsed), content: jest.fn(async () => '<table><tr>Record</tr></table>') };
  const pending = readReadyPageContent(page, request());
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(page.content).not.toHaveBeenCalled();
  parsed = true;
  await expect(pending).resolves.toContain('Record');
});

test('final capture discards HTML if a new document starts loading during the read', async () => {
  const page = {
    evaluate: jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValue(true),
    content: jest.fn().mockResolvedValueOnce('<table></table>').mockResolvedValue('<table><tr>Record</tr></table>'),
  };
  await expect(readReadyPageContent(page, request())).resolves.toContain('Record');
  expect(page.content).toHaveBeenCalledTimes(2);
});

test('a document that never finishes parsing fails within the original budget', async () => {
  const page = { evaluate: jest.fn().mockResolvedValue(false), content: jest.fn() };
  const start = Date.now();
  await expect(readReadyPageContent(page, request(150))).rejects.toThrow();
  expect(Date.now() - start).toBeLessThan(700);
  expect(page.content).not.toHaveBeenCalled();
});

test('final readiness cancels without capturing partial HTML', async () => {
  const controller = new AbortController();
  const page = { evaluate: jest.fn().mockResolvedValue(false), content: jest.fn() };
  const pending = readReadyPageContent(page, { ...request(), signal: controller.signal });
  controller.abort(new Error('Client disconnected'));
  await expect(pending).rejects.toThrow();
  expect(page.content).not.toHaveBeenCalled();
});

test('final readiness recovers navigation but propagates browser crashes', async () => {
  const page = { evaluate: jest.fn().mockRejectedValueOnce(navigationError()).mockResolvedValue(true), content: jest.fn().mockResolvedValue('Record') };
  await expect(readReadyPageContent(page, request())).resolves.toBe('Record');
  page.evaluate.mockRejectedValue(new Error('Page crashed'));
  await expect(readReadyPageContent(page, request())).rejects.toThrow('Page crashed');
});

test.each([
  'Execution context was destroyed, most likely because of a navigation.',
  'Protocol error (Runtime.callFunctionOn): Cannot find context with specified id',
  'page.content: Unable to retrieve content because the page is navigating and changing the content.',
])('recovers a transient document read: %s', async message => {
  const page = { content: jest.fn().mockRejectedValueOnce(new Error(message)).mockResolvedValue('<body>Record after redirect</body>') };
  await expect(readPageContent(page, request())).resolves.toContain('Record after redirect');
  expect(page.content).toHaveBeenCalledTimes(2);
});

test('selector readiness is retried against the new document', async () => {
  const page = { content: jest.fn(), evaluate: jest.fn().mockRejectedValueOnce(navigationError()).mockResolvedValue(true) };
  await waitForPageContent(page, { ...request(), render: { mode: 'always', wait_for_selector: '#record' } });
  expect(page.evaluate).toHaveBeenCalledTimes(2);
  expect(page.content).not.toHaveBeenCalled();
});

test('automatic readiness recovers without requiring a large page', async () => {
  const page = { content: jest.fn().mockRejectedValueOnce(navigationError()).mockResolvedValue('<body>Record</body>'), evaluate: jest.fn() };
  await waitForPageContent(page, request());
  expect(page.content).toHaveBeenCalledTimes(2);
});

test.each(['Target closed', 'Session closed', 'Invalid selector', 'Page crashed'])('does not retry unrelated failure: %s', async message => {
  const error = new Error(message);
  const page = { content: jest.fn().mockRejectedValue(error) };
  await expect(readPageContent(page, request())).rejects.toBe(error);
  expect(page.content).toHaveBeenCalledTimes(1);
});

test('repeated navigation cannot extend the request deadline', async () => {
  const page = { content: jest.fn().mockRejectedValue(navigationError()) };
  const started = Date.now();
  await expect(readPageContent(page, request(150))).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(700);
  // Timer rounding can permit one last read just before expiry on Windows.
  // The contract is bounded execution, not an exact number of read attempts.
  const callsAtExpiry = page.content.mock.calls.length;
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(page.content).toHaveBeenCalledTimes(callsAtExpiry);
});

test('a hung content read remains bounded by the request deadline', async () => {
  const page = { content: jest.fn(() => new Promise<string>(() => {})) };
  await expect(readPageContent(page, request(50))).rejects.toThrow('deadline');
  expect(page.content).toHaveBeenCalledTimes(1);
});

test('cancellation stops navigation recovery without starting another read', async () => {
  const controller = new AbortController();
  const page = { content: jest.fn().mockRejectedValue(navigationError()) };
  const pending = readPageContent(page, { ...request(), signal: controller.signal });
  const assertion = expect(pending).rejects.toThrow();
  controller.abort(new Error('Client disconnected'));
  await assertion;
  expect(page.content).toHaveBeenCalledTimes(1);
});

test('expired requests do not touch the page', async () => {
  const page = { content: jest.fn().mockRejectedValue(navigationError()) };
  await expect(readPageContent(page, request(-1))).rejects.toThrow();
  expect(page.content).not.toHaveBeenCalled();
});

test('navigation recovery has its own cap even without an outer deadline', async () => {
  const page = { content: jest.fn().mockRejectedValue(navigationError()) };
  const started = Date.now();
  await expect(readPageContent(page, { url: 'https://example.com' })).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(4500);
  expect(page.content.mock.calls.length).toBeLessThanOrEqual(31);
});

test('a successful slow read is not limited by the navigation recovery allowance', async () => {
  const page = { content: jest.fn(() => new Promise<string>(resolve => setTimeout(() => resolve('large document'), 3100))) };
  await expect(readPageContent(page, request(4500))).resolves.toBe('large document');
  expect(page.content).toHaveBeenCalledTimes(1);
});
