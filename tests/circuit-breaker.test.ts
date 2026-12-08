import { CircuitBreaker, CircuitOpenError } from '../src/services/circuit-breaker';

describe('Circuit Breaker', () => {
  it('should start in closed state', () => {
    const cb = new CircuitBreaker({ name: 'test' });
    expect(cb.getState()).toBe('closed');
    expect(cb.isOpen()).toBe(false);
  });

  it('should open after reaching failure threshold', () => {
    const cb = new CircuitBreaker({ name: 'test', failureThreshold: 3 });

    cb.recordFailure();
    expect(cb.getState()).toBe('closed');

    cb.recordFailure();
    expect(cb.getState()).toBe('closed');

    cb.recordFailure();
    expect(cb.getState()).toBe('open');
    expect(cb.isOpen()).toBe(true);
  });

  it('should reset to closed on success', () => {
    const cb = new CircuitBreaker({ name: 'test', failureThreshold: 2 });

    cb.recordFailure();
    cb.recordSuccess();
    expect(cb.getState()).toBe('closed');

    // Should need full threshold again
    cb.recordFailure();
    expect(cb.getState()).toBe('closed');
  });

  it('should transition to half-open after reset time', async () => {
    const cb = new CircuitBreaker({ name: 'test', failureThreshold: 1, resetTimeMs: 50 });

    cb.recordFailure();
    expect(cb.getState()).toBe('open');

    await new Promise(r => setTimeout(r, 60));
    expect(cb.getState()).toBe('half-open');
  });

  it('should close from half-open on success', async () => {
    const cb = new CircuitBreaker({ name: 'test', failureThreshold: 1, resetTimeMs: 50 });

    cb.recordFailure();
    expect(cb.getState()).toBe('open');

    await new Promise(r => setTimeout(r, 60));
    expect(cb.isOpen()).toBe(false); // half-open allows through

    cb.recordSuccess();
    expect(cb.getState()).toBe('closed');
  });

  it('should execute function when closed', async () => {
    const cb = new CircuitBreaker({ name: 'test' });
    const result = await cb.execute(() => Promise.resolve('ok'));
    expect(result).toBe('ok');
  });

  it('should throw CircuitOpenError when open', async () => {
    const cb = new CircuitBreaker({ name: 'test', failureThreshold: 1, resetTimeMs: 60000 });
    cb.recordFailure();

    await expect(cb.execute(() => Promise.resolve('ok'))).rejects.toThrow(CircuitOpenError);
  });
});
