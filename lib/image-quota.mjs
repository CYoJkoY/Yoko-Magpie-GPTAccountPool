export const quotaIssues = Object.freeze({
  "not-reported": "官方未返回生图额度；Codex / API 额度不等于 ChatGPT 生图额度",
  "access-denied": "官方拒绝额度查询；当前授权可能不支持 ChatGPT 网页生图接口",
  "insufficient-scope": "当前令牌缺少网页额度查询权限，请使用官方支持的授权方式",
  "verification-required": "官方要求完成网页验证，请在官方页面操作后重试",
  "rate-limited": "额度接口限流，请等待下次允许检查时间",
  "transient-error": "额度接口连接暂时失败，请稍后重试",
  "unsupported-response": "额度接口返回格式不兼容，未将异常数据记为零",
  "region-unsupported": "官方拒绝当前网络地区；请核实官方服务可用性和已配置的网络设置",
  "network-configuration": "已配置的网络代理格式不受支持，请检查网络设置",
  "interaction-required": "官方要求邮件验证或其他人工操作，请在官方页面完成后重试",
  "login-failed": "网页登录或两步验证未通过，请检查账号资料；不会反复尝试密码",
  "identity-mismatch": "官方返回的登录身份与导入邮箱不符，未写入令牌或额度",
  "missing-credentials": "缺少密码或有效访问令牌，无法执行批量登录查询",
});

export const quotaAccessLabels = Object.freeze({
  session: "可使用已保存的 ChatGPT 网页会话查询，无需 Codex OAuth 授权",
  token: "可使用已保存的访问令牌查询，无需额外 OAuth 授权",
  missing: "可在额度面板执行批量登录并查额度，使用已保存的密码和两步验证；无需 Codex OAuth 授权",
});

function remainingCount(value) {
  if (typeof value === "string" && /^\d{1,16}$/.test(value.trim())) value = Number(value.trim());
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function resetTime(value) {
  let timestamp;
  if (typeof value === "number" || (typeof value === "string" && /^\d{10,13}$/.test(value))) {
    const numeric = Number(value);
    timestamp = numeric < 1e12 ? numeric * 1000 : numeric;
  } else if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp >= 0 && timestamp <= 8640000000000000 ? new Date(timestamp).toISOString() : undefined;
}

export function parseImageQuota(data) {
  const progress = data.limits_progress;
  if (progress == null) return { status: "quota-unknown", quotaIssue: "not-reported" };
  if (!Array.isArray(progress)) return { status: "quota-unknown", quotaIssue: "unsupported-response" };
  const limits = progress.filter(item => item?.feature_name === "image_gen");
  if (!limits.length) return { status: "quota-unknown", quotaIssue: "not-reported" };
  const imageQuota = remainingCount(limits[0].remaining);
  if (imageQuota === null || limits.some(item => remainingCount(item.remaining) !== imageQuota)) {
    return { status: "quota-unknown", quotaIssue: "unsupported-response" };
  }
  const restoreAt = resetTime(limits[0].reset_after);
  return { status: imageQuota === 0 ? "limited" : "healthy", imageQuota, ...(restoreAt ? { restoreAt } : {}) };
}
