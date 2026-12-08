import { EventEmitter } from 'events';
import { releaseWorkerSession } from '../src/services/worker-session';

jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn() } }));

test.each([false, true])('session connection cleanup destroys only on unlock failure (%s)', async fails => {
  const client = Object.assign(new EventEmitter(), {
    query: jest.fn(async () => { if (fails) throw new Error('connection unavailable'); }),
    release: jest.fn(),
  });
  const own = jest.fn(), unrelated = jest.fn();
  client.on('error', own); client.on('error', unrelated);
  await releaseWorkerSession(client as any, own);
  expect(client.release).toHaveBeenCalledWith(fails);
  expect(client.release).toHaveBeenCalledTimes(1);
  expect(client.listeners('error')).toEqual([unrelated]);
});
