export interface RetryPolicy {
  host: string;
  timeoutMs: number;
}

export function normalizePolicy(policy: RetryPolicy): RetryPolicy;
