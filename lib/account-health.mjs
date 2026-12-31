import { isAccountDisabled } from "./account-meta.mjs";

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function accountHealth(account = {}, { nowMs = Date.now() } = {}) {
  const reasons = [];
  let score = 100;
  const add = (points, reason) => {
    score -= points;
    reasons.push({ code: reason.code, label: reason.label, points });
  };

  if (isAccountDisabled(account)) return { score: null, level: "paused", reasons: [] };
  if (account?.deadReason) add(70, { code: "dead", label: "账号已失效" });
  if (account?.quotaStatus === "unavailable" || account?.tokenState === "missing" || account?.tokenState === "invalid") {
    add(55, { code: "token", label: "授权不可用" });
  } else if (account?.quotaStatus === "needs_renew") {
    add(30, { code: "renew", label: "需要续期" });
  }
  if (Date.parse(account?.limitedUntil) > nowMs) add(35, { code: "image_limited", label: "图片限流" });
  else if (account?.quotaStatus === "limited") add(35, { code: "limited", label: "额度已用尽" });
  if (account?.quotaStatus === "error") add(20, { code: "quota_error", label: "额度检查失败" });

  const success = Number(account?.successCalls) || 0;
  const failure = Number(account?.failCalls) || 0;
  const attempts = success + failure;
  if (attempts >= 3) {
    const failureRate = failure / attempts;
    if (failureRate >= 0.5) add(25, { code: "failure_rate", label: "失败率较高" });
    else if (failureRate >= 0.2) add(12, { code: "failure_rate", label: "失败率偏高" });
  }
  if ((Number(account?.consecutiveFails) || 0) >= 2) {
    add(10 + Math.min(15, (Number(account.consecutiveFails) - 2) * 5), {
      code: "consecutive_failures", label: "连续失败",
    });
  }

  const cooldownMs = Date.parse(account?.failCooldownUntil || "");
  if (Number.isFinite(cooldownMs) && cooldownMs > nowMs) {
    add(15, { code: "cooldown", label: "正在冷却" });
  }
  const textLimitedMs = Date.parse(account?.textLimitedUntil || "");
  if (Number.isFinite(textLimitedMs) && textLimitedMs > nowMs) {
    add(8, { code: "text_limited", label: "文本限流" });
  }

  if (!reasons.length && !attempts && (account.quotaStatus === "unchecked" || account.quotaStatus == null)) {
    return { score: null, level: "unknown", reasons: [] };
  }
  const value = Math.round(clamp(score, 0, 100));
  const level = value >= 85 ? "good" : value >= 60 ? "watch" : value >= 30 ? "risk" : "critical";
  return { score: value, level, reasons };
}
