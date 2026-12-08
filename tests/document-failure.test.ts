import { EventEmitter } from 'events';
import { trackDocumentFailure } from '../src/services/document-failure';

test('main document failures survive selector waits, exclude subresources, and clear on new navigation', () => {
  const page = new EventEmitter() as EventEmitter & { mainFrame(): unknown };
  const frame = {}; page.mainFrame = () => frame;
  const request = (navigation: boolean, ownFrame = frame, text = 'net::ERR_TUNNEL_CONNECTION_FAILED') => ({
    isNavigationRequest: () => navigation, frame: () => ownFrame, failure: () => ({ errorText: text }),
  });
  const observer = trackDocumentFailure(page);
  page.emit('requestfailed', request(false)); expect(observer.current()).toBeUndefined();
  page.emit('requestfailed', request(true, {})); expect(observer.current()).toBeUndefined();
  page.emit('requestfailed', request(true)); expect(observer.current()).toBe('net::ERR_TUNNEL_CONNECTION_FAILED');
  page.emit('request', request(false)); expect(observer.current()).toBe('net::ERR_TUNNEL_CONNECTION_FAILED');
  page.emit('request', request(true)); expect(observer.current()).toBeUndefined();
  observer.dispose(); expect(page.listenerCount('requestfailed')).toBe(0); expect(page.listenerCount('request')).toBe(0);
});
