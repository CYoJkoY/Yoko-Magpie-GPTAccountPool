export const providerID = "gptfree-manager-pool";
export const providerName = "GPTFree 账号池";
export const poolMarker = "gptfree-manager-local-pool-v1";
export const codexBase = "https://chatgpt.com/backend-api/codex";
export const codexVersion = "0.164.0";
export const providerLimits = Object.freeze({ concurrency: 2, catalogMs: 60000, catalogTimeoutMs: 15000,
  catalogAccounts: 32, routingAccounts: 1000,
  imageAttempts: 3, cooldownMs: 30000, maxCooldownMs: 3600000,
  requestTimeoutMs: 300000, requestBytes: 4 * 1024 * 1024, catalogBytes: 2 * 1024 * 1024,
  eventBytes: 8 * 1024 * 1024, responseBytes: 32 * 1024 * 1024 });

export class ProviderError extends Error {
  constructor(message, status = 503, code = "pool_unavailable", retryAfter) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function providerFailure(error) {
  const known = error instanceof ProviderError;
  return Response.json({ error: { message: known ? error.message : "号池服务暂时不可用，请检查本地账号库后重试。",
    type: "provider_error", code: known ? error.code : "pool_unavailable" } }, {
    status: known ? error.status : 503,
    headers: { "Cache-Control": "no-store", ...(known && error.retryAfter ? { "Retry-After": String(error.retryAfter) } : {}) },
  });
}
