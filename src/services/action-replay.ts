import { FetchRequest } from '../types';
/** Caller asserts a fresh read-only search is independently safe to repeat. */
export function canReplaySearch(request: Partial<FetchRequest>): boolean {
  return request.actions_replay_safe === true && !!request.actions?.length
    && (request.method || 'GET') === 'GET' && !request.body && !request.session_id
    && request.actions_strict !== false && !!request.render?.wait_for_selector?.trim();
}
