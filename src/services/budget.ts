import { Budget } from '../types';
import { config } from '../config';

const COST_TIER_ORDER = { low: 1, medium: 2, high: 3 } as const;

export function createBudget(options?: { max_total_latency_ms?: number; max_cost_tier?: 'low' | 'medium' | 'high' }): Budget {
  // Default budget allows enough time for all strategies to attempt.
  // Individual strategy timeouts are controlled by defaultTimeoutMs/rendererTimeoutMs.
  const maxLatencyMs = options?.max_total_latency_ms || config.maxBudgetMs;
  const maxCostTier = options?.max_cost_tier || 'high';
  const startTime = Date.now();

  return {
    maxLatencyMs,
    maxCostTier,
    startTime,
    elapsed() {
      return Date.now() - startTime;
    },
    exceeded() {
      return this.elapsed() >= maxLatencyMs;
    },
  };
}

export function costTierAllows(current: 'low' | 'medium' | 'high', max: 'low' | 'medium' | 'high'): boolean {
  return COST_TIER_ORDER[current] <= COST_TIER_ORDER[max];
}
