import { canReplaySearch } from '../services/action-replay';
import { Request, Response, NextFunction } from 'express';
import { FetchRequest, strategyNames } from '../types';

const VALID_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
const METHODS_WITH_BODY = ['POST', 'PUT', 'PATCH'];
const MAX_BODY_SIZE = 1048576; // 1 MB
const VALID_STRATEGIES: readonly string[] = strategyNames;
const VALID_RENDER_MODES = ['auto', 'always', 'never'];
const VALID_COST_TIERS = ['low', 'medium', 'high'];
const VALID_ACTION_TYPES = ['click', 'fill', 'select', 'wait_for_selector', 'wait', 'press_key', 'scroll', 'evaluate', 'wait_for_navigation'];
const VALID_SCROLL_DIRECTIONS = ['up', 'down', 'left', 'right'];
const VALID_SELECTOR_STATES = ['visible', 'hidden'];
const MAX_ACTIONS = 20;
const MAX_WAIT_MS = 10000;
const MAX_SCRIPT_LENGTH = 5000;

export function validateFetchRequest(req: Request, res: Response, next: NextFunction): void {
  const body = (req.body && typeof req.body === 'object')
    ? req.body as Partial<FetchRequest>
    : {};

  // URL is required
  if (!body.url || typeof body.url !== 'string') {
    res.status(400).json({
      error: {
        code: 'INVALID_REQUEST',
        message: 'Field "url" is required and must be a string.',
      },
    });
    return;
  }

  // Method
  if (body.method && !VALID_METHODS.includes(body.method)) {
    res.status(400).json({
      error: {
        code: 'INVALID_REQUEST',
        message: `Invalid method "${body.method}". Allowed: ${VALID_METHODS.join(', ')}`,
      },
    });
    return;
  }

  // Body
  if (body.body !== undefined) {
    if (typeof body.body !== 'string') {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: 'body must be a string.' },
      });
      return;
    }
    if (body.body.length > MAX_BODY_SIZE) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: `body must be at most ${MAX_BODY_SIZE} bytes (1 MB).` },
      });
      return;
    }
    // Body only allowed with POST, PUT, PATCH
    const method = (body.method || 'GET').toUpperCase();
    if (!METHODS_WITH_BODY.includes(method)) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: `body is not allowed with method "${method}". Use POST, PUT, or PATCH.` },
      });
      return;
    }
  }

  // Strategy
  if (body.strategy !== undefined) {
    if (typeof body.strategy !== 'string' || !VALID_STRATEGIES.includes(body.strategy)) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: `Invalid strategy "${body.strategy}". Allowed: ${VALID_STRATEGIES.join(', ')}` },
      });
      return;
    }
  }

  // Render mode
  if (body.render?.mode && !VALID_RENDER_MODES.includes(body.render.mode)) {
    res.status(400).json({
      error: {
        code: 'INVALID_REQUEST',
        message: `Invalid render mode "${body.render.mode}". Allowed: ${VALID_RENDER_MODES.join(', ')}`,
      },
    });
    return;
  }

  // Headful
  if (body.render?.headful !== undefined && typeof body.render.headful !== 'boolean') {
    res.status(400).json({
      error: {
        code: 'INVALID_REQUEST',
        message: 'render.headful must be a boolean.',
      },
    });
    return;
  }

  // Max wait
  if (body.render?.max_wait_ms !== undefined) {
    if (typeof body.render.max_wait_ms !== 'number' || body.render.max_wait_ms < 1000 || body.render.max_wait_ms > 120000) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'render.max_wait_ms must be between 1000 and 120000.',
        },
      });
      return;
    }
  }

  if (body.render?.capture_network !== undefined && typeof body.render.capture_network !== 'boolean') {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'render.capture_network must be a boolean.' } });
    return;
  }
  if (body.render?.wait_for_selector !== undefined && (typeof body.render.wait_for_selector !== 'string' || !body.render.wait_for_selector.trim() || body.render.wait_for_selector.length > 2048)) {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'render.wait_for_selector must be a CSS selector between 1 and 2048 characters.' } });
    return;
  }
  if (body.budgets?.max_total_latency_ms !== undefined && (!Number.isFinite(body.budgets.max_total_latency_ms) || body.budgets.max_total_latency_ms < 1 || body.budgets.max_total_latency_ms > 1800000)) {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'budgets.max_total_latency_ms must be between 1 and 1800000 (30 minutes).' } });
    return;
  }

  // Cost tier
  if (body.budgets?.max_cost_tier && !VALID_COST_TIERS.includes(body.budgets.max_cost_tier)) {
    res.status(400).json({
      error: {
        code: 'INVALID_REQUEST',
        message: `Invalid cost tier "${body.budgets.max_cost_tier}". Allowed: ${VALID_COST_TIERS.join(', ')}`,
      },
    });
    return;
  }

  // Session ID
  if (body.session_id !== undefined) {
    if (typeof body.session_id !== 'string' || body.session_id.length < 1 || body.session_id.length > 128) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'session_id must be a string between 1 and 128 characters.',
        },
      });
      return;
    }
  }

  // Cache
  if (body.cache !== undefined) {
    if (typeof body.cache !== 'object' || body.cache === null) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'cache must be an object with optional "enabled" (boolean) and "max_age_s" (number) fields.',
        },
      });
      return;
    }
    if (body.cache.enabled !== undefined && typeof body.cache.enabled !== 'boolean') {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'cache.enabled must be a boolean.',
        },
      });
      return;
    }
    if (body.cache.max_age_s !== undefined) {
      if (typeof body.cache.max_age_s !== 'number' || body.cache.max_age_s < 0 || body.cache.max_age_s > 1209600) {
        res.status(400).json({
          error: {
            code: 'INVALID_REQUEST',
            message: 'cache.max_age_s must be between 0 and 1209600 (14 days).',
          },
        });
        return;
      }
    }
  }

  // Actions
  if (body.actions !== undefined) {
    if (!Array.isArray(body.actions)) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'actions must be an array.' } });
      return;
    }
    if (body.actions.length > MAX_ACTIONS) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `actions array must have at most ${MAX_ACTIONS} items.` } });
      return;
    }
    for (let i = 0; i < body.actions.length; i++) {
      const action = body.actions[i] as any;
      const prefix = `actions[${i}]`;
      if (!action || typeof action !== 'object' || !action.type) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: each action must have a "type" field.` } });
        return;
      }
      if (!VALID_ACTION_TYPES.includes(action.type)) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: invalid type "${action.type}". Allowed: ${VALID_ACTION_TYPES.join(', ')}` } });
        return;
      }
      // Selector-based actions
      if (['click', 'fill', 'select', 'wait_for_selector'].includes(action.type)) {
        if (!action.selector || typeof action.selector !== 'string') {
          res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: "${action.type}" requires a "selector" string.` } });
          return;
        }
      }
      // fill requires value
      if (action.type === 'fill' && (action.value === undefined || typeof action.value !== 'string')) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: "fill" requires a "value" string.` } });
        return;
      }
      // select requires value
      if (action.type === 'select' && (action.value === undefined || typeof action.value !== 'string')) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: "select" requires a "value" string.` } });
        return;
      }
      // wait requires duration_ms
      if (action.type === 'wait') {
        if (typeof action.duration_ms !== 'number' || action.duration_ms < 0 || action.duration_ms > MAX_WAIT_MS) {
          res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: "wait" requires duration_ms between 0 and ${MAX_WAIT_MS}.` } });
          return;
        }
      }
      // press_key requires key
      if (action.type === 'press_key' && (!action.key || typeof action.key !== 'string')) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: "press_key" requires a "key" string.` } });
        return;
      }
      // scroll direction validation
      if (action.type === 'scroll' && action.direction && !VALID_SCROLL_DIRECTIONS.includes(action.direction)) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: invalid scroll direction "${action.direction}". Allowed: ${VALID_SCROLL_DIRECTIONS.join(', ')}` } });
        return;
      }
      // evaluate requires script
      if (action.type === 'evaluate') {
        if (!action.script || typeof action.script !== 'string') {
          res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: "evaluate" requires a "script" string.` } });
          return;
        }
        if (action.script.length > MAX_SCRIPT_LENGTH) {
          res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: script must be at most ${MAX_SCRIPT_LENGTH} characters.` } });
          return;
        }
      }
      // wait_for_selector state validation
      if (action.type === 'wait_for_selector' && action.state && !VALID_SELECTOR_STATES.includes(action.state)) {
        res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: invalid state "${action.state}". Allowed: ${VALID_SELECTOR_STATES.join(', ')}` } });
        return;
      }
      // delay_after_ms (all actions except wait)
      if (action.delay_after_ms !== undefined) {
        if (typeof action.delay_after_ms !== 'number' || action.delay_after_ms < 0 || action.delay_after_ms > 10000) {
          res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: delay_after_ms must be between 0 and 10000.` } });
          return;
        }
      }
      // delay_ms (fill only — per-keystroke typing delay)
      if (action.type === 'fill' && action.delay_ms !== undefined) {
        if (typeof action.delay_ms !== 'number' || action.delay_ms < 0 || action.delay_ms > 200) {
          res.status(400).json({ error: { code: 'INVALID_REQUEST', message: `${prefix}: delay_ms must be between 0 and 200.` } });
          return;
        }
      }
    }
  }
  if (body.actions_strict !== undefined && typeof body.actions_strict !== 'boolean') {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'actions_strict must be a boolean.' } });
    return;
  }

  if (body.actions_replay_safe !== undefined && typeof body.actions_replay_safe !== 'boolean') {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'actions_replay_safe must be a boolean.' } }); return;
  }
  if (body.actions_replay_safe === true && !canReplaySearch(body)) {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Search replay requires GET, actions, strict mode, no body or session_id, and render.wait_for_selector for the expected results. Use only for independently repeatable read-only searches; leave disabled for pagination and writes.' } }); return;
  }

  // Max redirects
  if (body.policy?.max_redirects !== undefined) {
    if (typeof body.policy.max_redirects !== 'number' || body.policy.max_redirects < 0 || body.policy.max_redirects > 20) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'policy.max_redirects must be between 0 and 20.',
        },
      });
      return;
    }
  }

  // Accept legacy clients, but never forward the retired option to workers.
  if (body.policy && typeof body.policy === 'object') {
    delete (body.policy as Record<string, unknown>).respect_robots;
  }
  next();
}
