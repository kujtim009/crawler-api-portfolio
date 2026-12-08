export type PageAction =
  | { type: 'click'; selector: string; timeout_ms?: number; ignore_if_not_visible?: boolean; delay_after_ms?: number }
  | { type: 'fill'; selector: string; value: string; clear?: boolean; timeout_ms?: number; delay_ms?: number; delay_after_ms?: number }
  | { type: 'select'; selector: string; value: string; timeout_ms?: number; delay_after_ms?: number }
  | { type: 'wait_for_selector'; selector: string; state?: 'visible' | 'hidden'; timeout_ms?: number; delay_after_ms?: number }
  | { type: 'wait'; duration_ms: number }
  | { type: 'press_key'; key: string; selector?: string; delay_after_ms?: number }
  | { type: 'scroll'; direction?: 'up' | 'down' | 'left' | 'right'; amount_px?: number; selector?: string; delay_after_ms?: number }
  | { type: 'evaluate'; script: string; delay_after_ms?: number }
  | { type: 'wait_for_navigation'; timeout_ms?: number; delay_after_ms?: number };

export interface ActionResult {
  step: number;
  type: string;
  success: boolean;
  duration_ms: number;
  error?: string;
  return_value?: any;  // for evaluate actions
}

export interface FetchRequest {
  /** Internal execution state; overwritten at the API boundary. */
  signal?: AbortSignal;
  deadlineAt?: number;
  url: string;
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: string;
  headers?: Record<string, string>;
  render?: {
    mode: 'auto' | 'always' | 'never';
    max_wait_ms?: number;
    headful?: boolean;
    /** Opt-in: capture XHR/fetch API responses during browser rendering */
    capture_network?: boolean;
    /** Wait for this visible selector before returning a rendered page. */
    wait_for_selector?: string;
  };
  geo?: {
    country?: string;
  };
  policy?: {
    require_owner_permission_on_challenge?: boolean;
    max_redirects?: number;
    max_response_bytes?: number;
  };
  budgets?: {
    max_total_latency_ms?: number;
    max_cost_tier?: 'low' | 'medium' | 'high';
  };
  session_id?: string;
  idempotency_key?: string;
  cache?: {
    enabled?: boolean;
    max_age_s?: number;
  };
  actions?: PageAction[];
  actions_replay_safe?: boolean; // Explicit fresh read-only search replay opt-in
  actions_strict?: boolean;  // default true — abort on first action failure
  strategy?: StrategyName;
}

export interface SessionCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  hostOnly?: boolean;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface SessionContext {
  sessionId: string;
  cookies: SessionCookie[];
  proxyUrl: string | null;    // Sticky proxy binding
  referrer: string | null;    // Previous URL for referrer chain
  lastStrategy: StrategyName | null; // Last working strategy (prefer reuse)
}

export interface FetchTimings {
  dns: number;
  connect: number;
  ttfb: number;
  download: number;
  total: number;
}

export interface RetrievalMetadata {
  strategy: StrategyName;
  rendered: boolean;
  proxy_used: boolean;
  proxy_type: 'none' | 'datacenter' | 'residential';
  browser_engine?: 'playwright-chromium' | 'playwright-firefox' | 'puppeteer-chromium' | 'scrapling-chromium';
  attempts: number;
  timings_ms?: FetchTimings;
}

export interface SiteAnalysisResult {
  difficulty: string;
  difficulty_score: number;
  antibot_provider: string | null;
  challenge_detected: boolean;
  challenge_type: string | null;
  signals: string[];
  factors: string[];
}

export interface FetchSuccessResponse {
  execution?: { job_id: string; worker_id: string | null; queue_ms: number | null };
  trace_id: string;
  final_url: string;
  status_code: number;
  response_headers: Record<string, string>;
  html: string;
  retrieval: RetrievalMetadata;
  site_analysis: SiteAnalysisResult;
  session?: {
    id: string;
    request_count: number;
    created_at: string;
    expires_at: string;
  };
  cache?: {
    status: 'HIT' | 'MISS';
    cached_at?: string;
    expires_at?: string;
    age_seconds?: number;
  };
  actions_result?: {
    total_actions: number;
    completed: number;
    failed: number;
    total_duration_ms: number;
    steps: ActionResult[];
  };
  network_captures?: NetworkCapture[];
}

export interface FetchErrorResponse {
  retry_after_seconds?: number;
  execution?: { job_id: string; worker_id: string | null; queue_ms: number | null };
  trace_id: string;
  final_url?: string;
  status_code?: number;
  error: {
    code: ErrorCode;
    message: string;
  };
  retrieval?: Partial<RetrievalMetadata>;
  site_analysis?: SiteAnalysisResult;
  actions_result?: StrategyResult['actionResults'];
}

export type FetchResponse = FetchSuccessResponse | FetchErrorResponse;

export const strategyNames = [
  'http_fetch',
  'http_fetch_dc_proxy',
  'render_fetch',
  'render_fetch_dc_proxy',
  'render_fetch_res_proxy',
  'headful_render',
  'headful_render_res_proxy',
  'scrapling_render_res_proxy',
  'scrapling_headful_res_proxy',
  'playwright_chromium',
  'playwright_chromium_dc_proxy',
  'playwright_chromium_res_proxy',
  'playwright_firefox',
  'playwright_firefox_res_proxy',
] as const;
export type StrategyName = typeof strategyNames[number];

export type ErrorCode =
  | 'INVALID_URL'
  | 'DNS_RESOLUTION_FAILED'
  | 'SSRF_BLOCKED'
  | 'RATE_LIMITED_RETRY_SCHEDULED'
  | 'CHALLENGE_DETECTED'
  | 'CHALLENGE_DETECTED_POLICY_BLOCK'
  | 'ACCESS_DENIED'
  | 'FAILED_WITHIN_BUDGET'
  | 'CIRCUIT_OPEN'
  | 'QUOTA_EXCEEDED'
  | 'SERVER_BUSY'
  | 'TIMEOUT'
  | 'METHOD_NOT_ALLOWED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'AUTH_REQUIRED'
  | 'INTERNAL_ERROR';

/** A captured XHR/fetch network response intercepted during browser rendering */
export interface NetworkCapture {
  url: string;
  method: string;
  status: number;
  mime_type: string;
  body_size: number;
  body?: string;  // Only for JSON/text responses under size limit
}

export interface StrategyResult {
  success: boolean;
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer | null;
  finalUrl: string;
  timings: FetchTimings;
  error?: string;
  challengeDetected?: boolean;
  cookies?: SessionCookie[];
  actionResults?: {
    total_actions: number;
    completed: number;
    failed: number;
    total_duration_ms: number;
    steps: ActionResult[];
  };
  networkCaptures?: NetworkCapture[];
}

export interface Budget {
  maxLatencyMs: number;
  maxCostTier: 'low' | 'medium' | 'high';
  startTime: number;
  elapsed(): number;
  exceeded(): boolean;
}

export interface DomainProfile {
  domain: string;
  successRateByStrategy: Record<StrategyName, number>;
  avgLatencyMs: Record<StrategyName, number>;
  blockRate: number;
  lastUpdated: number;
}
