import { dispatch } from '../src/services/distributed';
import { getPool } from '../src/services/database';
jest.mock('../src/services/database', () => ({ getPool: jest.fn() }));

test('malformed URLs keep the API validation contract before queue admission', async () => {
  expect(await dispatch({url:'not a URL'})).toMatchObject({error:{code:'INVALID_URL'}});
  expect(getPool).not.toHaveBeenCalled();
});

test('an already disconnected request is never enqueued', async () => {
  const controller=new AbortController(); controller.abort();
  expect(await dispatch({url:'https://example.com'},controller.signal)).toMatchObject({error:{code:'TIMEOUT'}});
  expect(getPool).not.toHaveBeenCalled();
});


test('a completed result survives failure to release its queue subscriber', async () => {
  const client = { query: jest.fn(async (sql: string) => sql.includes('count(*)') ? { rows: [{ n: 0 }] } : { rows: [] }), release: jest.fn() };
  const query = jest.fn(async (sql: string) => {
    if (sql.startsWith('SELECT state')) return { rows: [{ result: { trace_id: 'origin', html: '<p>Record</p>' }, worker_id: 'worker-1', created_at: new Date(), started_at: new Date() }] };
    throw new Error('private database failure');
  });
  (getPool as jest.Mock).mockReturnValue({ connect: async () => client, query });
  await expect(dispatch({ url: 'https://example.com' })).resolves.toMatchObject({ html: '<p>Record</p>', execution: { worker_id: 'worker-1' } });
  expect(client.release).toHaveBeenCalledTimes(1);
});
