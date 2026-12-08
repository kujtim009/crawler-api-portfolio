import { config } from '../config';
import { logger } from '../utils/logger';

type CircuitState = 'closed' | 'open' | 'half-open';

interface CircuitBreakerOptions {
  failureThreshold: number;
  resetTimeMs: number;
  name: string;
}

export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private failureCount = 0;
  private lastFailureTime = 0;
  private readonly options: CircuitBreakerOptions;

  constructor(options: Partial<CircuitBreakerOptions> & { name: string }) {
    this.options = {
      failureThreshold: options.failureThreshold ?? config.circuitBreakerThreshold,
      resetTimeMs: options.resetTimeMs ?? config.circuitBreakerResetMs,
      name: options.name,
    };
  }

  isOpen(): boolean {
    if (this.state === 'open') {
      // Check if reset period has passed
      if (Date.now() - this.lastFailureTime >= this.options.resetTimeMs) {
        this.state = 'half-open';
        logger.info(`Circuit breaker "${this.options.name}" transitioning to half-open`);
        return false;
      }
      return true;
    }
    return false;
  }

  recordSuccess(): void {
    if (this.state === 'half-open') {
      logger.info(`Circuit breaker "${this.options.name}" closing after successful probe`);
    }
    this.failureCount = 0;
    this.state = 'closed';
  }

  recordFailure(): void {
    this.failureCount++;
    this.lastFailureTime = Date.now();

    if (this.failureCount >= this.options.failureThreshold) {
      this.state = 'open';
      logger.warn(`Circuit breaker "${this.options.name}" opened after ${this.failureCount} failures`);
    }
  }

  getState(): CircuitState {
    // Re-evaluate in case timer expired
    if (this.state === 'open' && Date.now() - this.lastFailureTime >= this.options.resetTimeMs) {
      this.state = 'half-open';
    }
    return this.state;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (this.isOpen()) {
      throw new CircuitOpenError(this.options.name);
    }

    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (err) {
      this.recordFailure();
      throw err;
    }
  }
}

export class CircuitOpenError extends Error {
  constructor(public readonly circuitName: string) {
    super(`Circuit breaker "${circuitName}" is open`);
    this.name = 'CircuitOpenError';
  }
}

// Registry of circuit breakers per domain/strategy
const breakers = new Map<string, CircuitBreaker>();

export function getCircuitBreaker(key: string): CircuitBreaker {
  let breaker = breakers.get(key);
  if (!breaker) {
    breaker = new CircuitBreaker({ name: key });
    breakers.set(key, breaker);
  }
  return breaker;
}

export function clearCircuitBreakers(): void {
  breakers.clear();
}
