import { EventEmitter } from 'node:events';
import { trackDocumentResponse } from '../src/services/document-response';

test('tracks redirected main documents while ignoring subresources and iframe navigations', () => {
  const frame = {};
  const page = Object.assign(new EventEmitter(), { mainFrame: () => frame });
  const response = (status: number, navigation = true, target = frame) => ({
    status, request: () => ({ isNavigationRequest: () => navigation }), frame: () => target,
  });
  const tracker = trackDocumentResponse<ReturnType<typeof response>>(page);
  expect(tracker.current()).toBeUndefined();
  const initial = response(202);
  page.emit('response', initial);
  expect(tracker.current()).toBe(initial);
  page.emit('response', response(500, false));
  page.emit('response', response(404, true, {}));
  expect(tracker.current()).toBe(initial);
  const final = response(200);
  page.emit('response', final);
  expect(tracker.current()).toBe(final);
  tracker.dispose();
  expect(page.listenerCount('response')).toBe(0);
});
