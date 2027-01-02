import { credentialSummary, decodeFile, firstColumn, maskedEmail, maxBytes, parseBatch } from "./import-format.mjs";
import { authorizationLabels, maintenanceLabels, setupMaintenance } from "./maintenance-ui.js";
import { quotaAccessLabels, quotaIssues } from "./image-quota.mjs";
import { providerLabels, setupProvider } from "./provider-ui.js";
import { setupAuthorization } from "./authorization-ui.js";
import { setupWebLogin } from "./web-login-ui.js";

const byId = id => document.getElementById(id);
const searchIndex = new WeakMap();
const icons = {
  link: "M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2",
  refresh: "M20 5v6h-6M4 19v-6h6M4 9a8.4 8.4 0 0 1 16 2M20 15a8.4 8.4 0 0 1-16-2",
  history: "M3 4v6h6M4 9a8.8 8.8 0 1 1 0 7M12 7v5l3 2",
  sync: "M12 3v12m-5-5 5 5 5-5M4 14v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5",
  plus: "M12 4v16M4 12h16", search: "M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM16 16l5 5",
  edit: "M4 20l4-1 12-12-3-3L5 16zM14 7l3 3", left: "m15 6-6 6 6 6", right: "m9 6 6 6-6 6",
  shield: "M12 3 4 6v6q0 6 8 10 8-4 8-10V6zM9 12l2 2 4-4",
};
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", icons[name]);
  svg.append(path);
  return svg;
}
for (const item of document.querySelectorAll("[data-icon]")) item.prepend(icon(item.dataset.icon));
function element(type, text = "", className = "") {
  const item = document.createElement(type);
  item.className = className;
  item.textContent = text;
  return item;
}
function message(id, text) {
  byId(id).textContent = text || "";
  byId(id).hidden = !text;
}
const levels = { good: "良好", watch: "关注", risk: "风险", critical: "异常", unknown: "暂无数据", paused: "已暂停" };
const groups = { normal: "常用组", burner: "备用组" };
const labels = { import: "批量导入", sync: "本机同步", meta: "编辑标签与备注", tags: "批量标签", group: "调整分组", pause: "暂停管理", resume: "恢复管理", remove: "移除记录", audit: "操作记录", "web-login": "网页会话恢复" };
const authLabels = { "address-only": "仅邮箱", stored: "资料已保存 · 未校验", "login-required": "资料已保存 · 待登录", unverified: "令牌已保存 · 未校验", expired: "令牌已过期" };
const fieldLabels = { password: "密码", totp: "2FA", accessToken: "访问令牌", refreshToken: "刷新令牌", idToken: "ID 令牌", sessionToken: "会话令牌", mailUrl: "邮箱链接", accountId: "账号 ID", expiresAt: "过期时间", webAccessToken: "网页访问令牌", webExpiresAt: "网页会话过期时间", webAccountId: "网页账号 ID", webSession: "网页浏览器会话" };
const quotaLabels = { stale: "数据过期", error: "检查异常", blocked: "限流或冷却", unchecked: "未检查", paused: "已暂停" };
const needsReview = row => row.quotaState === "stale" || row.quotaState === "error";
const hasQuota = row => row.quotaState === "available" || row.quotaState === "limited";
const lastUse = row => Math.max(Date.parse(row.lastUsedAt) || 0, Date.parse(row.textLastUsedAt) || 0);
const categories = { all: "全部账号", good: "良好", attention: "需关注", unknown: "暂无数据", paused: "已暂停" };
const category = row => Object.hasOwn(categories, row.health.level) ? row.health.level : "attention";
const pageSize = 25;
const selected = new Set();
const modal = byId("modal");
const hasDialog = () => Boolean(document.querySelector("dialog[open]"));
const pageKey = document.querySelector('meta[name="page-key"]').content;
let snapshot = { accounts: [] };
let sortCache;
let sorted;
const recentRows = new Map();
let visible = [];
let statusFilter = "all";
let page = 1;
let action;
let targets;
let busy = false;
let expired = false;
let loading = false;
let polling = false;
let interval;
let historyRows = [];
let historyRequest = 0;
function indexRow(row) {
  const value = [row.email, `#${row.slot}`, row.meta.note, ...row.meta.tags].join("\u0000").toLowerCase();
  searchIndex.set(row, value);
  return value;
}

const formatter = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
const date = value => value ? formatter.format(new Date(value)) : "未检查";
class ConnectionError extends Error {}
async function api(path, data) {
  const headers = { "X-GPTFree-Session": pageKey };
  if (data) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(`api/${path}`, { method: data ? "POST" : "GET", headers, credentials: "omit", body: JSON.stringify(data),
      signal: data ? undefined : AbortSignal.timeout(8000) });
  } catch {
    throw new ConnectionError(data ? "保存结果未知，请先保留草稿并刷新核对，避免重复提交。" : "无法连接管理服务。若已更新插件或更改端口，请从 Magpie 重新打开管理页。");
  }
  if (response.status === 401) {
    expired = true;
    throw Object.assign(new Error(data ? "服务已更新或页面已过期，本次操作未提交。请保留输入内容，关闭对话框后刷新。" : "服务已更新或页面已过期，请刷新管理页。"), { status: 401 });
  }
  if (response.status === 503) throw new ConnectionError("管理服务正在更新，请稍后重试。");
  if (response.status === 204) return null;
  if (path === "ping") throw new Error("管理页版本已变化，请从 Magpie 重新打开。");
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || "读取失败，请刷新重试。"), { status: response.status });
  return result;
}
function renderMetrics(rows) {
  let remaining = 0, measured = 0, review = 0;
  let imageSuccess = 0, imageFailure = 0, textSuccess = 0, textFailure = 0;
  for (const row of rows) {
    if (hasQuota(row)) {
      remaining += row.imageQuota;
      measured++;
    }
    if (needsReview(row)) review++;
    imageSuccess += row.successCalls;
    imageFailure += row.failCalls;
    textSuccess += row.textSuccessCalls;
    textFailure += row.textFailCalls;
  }
  byId("remaining").textContent = measured ? `${remaining} 次` : "—";
  byId("coverage").textContent = `有效记录 ${measured} / ${rows.length}`;
  byId("reviewCount").textContent = `${review} 个`;
  byId("reviewCount").classList.toggle("flag", review > 0);
  for (const [kind, success, failure] of [["image", imageSuccess, imageFailure], ["text", textSuccess, textFailure]]) {
    const total = success + failure;
    byId(`${kind}Rate`).textContent = total ? `${(100 * success / total).toFixed(1)}%` : "—";
    byId(`${kind}Counts`).textContent = total ? `${success} 成功 · ${failure} 失败` : "暂无调用记录";
  }
}
function renderSummary() {
  const counts = { all: snapshot.accounts.length };
  for (const row of snapshot.accounts) counts[category(row)] = (counts[category(row)] || 0) + 1;
  for (const [key, title] of Object.entries(categories)) {
    const button = element("button", "", key);
    button.append(element("span", title), element("strong", "0"));
    button.onclick = () => { statusFilter = key; resetPage(); };
    byId("summary").append(button);
    button.lastChild.textContent = counts[key] ?? 0;
  }
}
function updateSelection() {
  const chosen = visible.filter(row => selected.has(row.id));
  const paused = chosen.filter(row => row.meta.disabled).length;
  byId("all").checked = chosen.length > 0 && chosen.length === visible.length;
  byId("all").indeterminate = chosen.length > 0 && chosen.length !== visible.length;
  byId("bulk").hidden = !chosen.length;
  byId("picked").textContent = `已选 ${chosen.length} 项`;
  byId("pause").disabled = paused === chosen.length;
  byId("resume").disabled = !paused;
  byId("remove").disabled = paused !== chosen.length;
  byId("remove").title = byId("remove").disabled ? "请先暂停所有选中记录" : "移除已暂停的记录";
  byId("batchAuthorize").disabled = paused > 0;
  byId("batchAuthorize").title = paused > 0 ? "请先恢复选中的暂停账号" : "依次通过官方页面授权选中账号";
  for (const checkbox of byId("list").querySelectorAll("input")) checkbox.checked = selected.has(checkbox.value);
}
function renderRow(row) {
  const line = element("article", "", "columns row");
  const check = element("input");
  check.type = "checkbox";
  check.value = row.id;
  check.setAttribute("aria-label", `选择 ${row.email} #${row.slot}`);
  check.onchange = () => {
    if (check.checked) selected.add(row.id);
    else selected.delete(row.id);
    updateSelection();
  };
  const identity = element("div", "", "identity");
  identity.append(element("strong", row.email), element("small", `#${row.slot} · ${groups[row.group]}`));
  const auth = element("small", authorizationLabels[row.auth?.status] || authLabels[row.auth?.state || "address-only"]);
  auth.title = row.auth?.fields.map(name => fieldLabels[name]).join(" · ") || "未保存登录资料";
  if (row.auth?.expiresAt) auth.title += ` · 令牌最早过期 ${date(row.auth.expiresAt)}`;
  if (row.auth?.refreshable) auth.title += " · 已保存刷新令牌（是否能续期仍取决于官方响应）";
  identity.append(auth);
  identity.append(element("small", providerLabels[row.provider?.state] || "供应商：待检查"));
  if (row.maintenance) {
    const state = element("small", `${maintenanceLabels[row.maintenance.status]}${row.maintenance.quarantinedAt ? " · 已隔离" : ""}`);
    state.title = `最近检查 ${date(row.maintenance.checkedAt)} · 下次最早检查 ${date(row.maintenance.nextCheckAt)}`;
    identity.append(state);
  }
  const health = element("div", "", "health");
  const { level, score, reasons } = row.health;
  health.append(element("span", `${levels[level]}${score === null ? "" : ` · ${score}`}`, `badge ${level}`));
  if (reasons.length) health.append(element("small", reasons.map(item => item.label).join("、")));
  const quota = element("div", "", "quota");
  const value = hasQuota(row) ? `${row.imageQuota} 次` : row.quotaState === "unchecked" && row.maintenance?.status === "quota-unknown" ? "额度未知" : quotaLabels[row.quotaState];
  quota.append(element("strong", value, needsReview(row) ? "flag" : ""));
  if (row.maintenance?.status === "quota-unknown") {
    quota.append(element("small", quotaIssues[row.maintenance.quotaIssue] || "生图余额未知，不代表余额为零"));
  } else if (!hasQuota(row)) {
    const fields = row.auth?.fields || [];
    const method = fields.includes("sessionToken") || fields.includes("webAccessToken") || fields.includes("webSession") ? "session" : fields.includes("accessToken") ? "token" : "missing";
    quota.append(element("small", quotaAccessLabels[method]));
  }
  if (row.quotaCheckedAt) quota.append(element("small", date(row.quotaCheckedAt)));
  if (row.quotaState === "blocked") {
    quota.append(element("small", `受限至 ${date(Math.max(Date.parse(row.limitedUntil) || 0, Date.parse(row.cooldownUntil) || 0))}`));
  } else if (row.quotaState === "limited" && row.restoreAt) quota.append(element("small", `预计恢复 ${date(row.restoreAt)}`));
  const calls = element("div", `图片 ${row.successCalls} / ${row.failCalls}`, "calls");
  if (row.textSuccessCalls || row.textFailCalls) calls.append(element("small", `文本 ${row.textSuccessCalls} / ${row.textFailCalls}`));
  if (lastUse(row)) calls.append(element("small", `最近 ${date(lastUse(row))}`));
  const meta = element("div", "", "meta");
  for (const tag of row.meta.tags) meta.append(element("span", tag, "tag"));
  if (row.meta.note) meta.append(element("small", row.meta.note));
  if (!meta.childElementCount) meta.textContent = "—";
  const edit = element("button", "", "edit");
  edit.setAttribute("aria-label", `编辑 ${row.email} #${row.slot}`);
  edit.append(icon("edit"));
  edit.onclick = () => openDialog("meta", [row]);
  line.append(check, identity, health, quota, calls, meta, edit);
  return line;
}
function render() {
  for (const button of byId("summary").children) button.setAttribute("aria-pressed", String(button.className === statusFilter));
  const query = byId("search").value.trim().toLowerCase();
  const tag = byId("tag").value;
  const group = byId("group").value;
  const quota = byId("quotaFilter").value;
  const authorization = byId("authorizationFilter").value;
  const sorts = {
    recent: (first, second) => Date.parse(second.addedAt) - Date.parse(first.addedAt),
    checked: (first, second) => (Date.parse(second.quotaCheckedAt) || 0) - (Date.parse(first.quotaCheckedAt) || 0),
    health: (first, second) => (first.health.score ?? Infinity) - (second.health.score ?? Infinity),
    quota: (first, second) => (hasQuota(first) ? first.imageQuota : Infinity) - (hasQuota(second) ? second.imageQuota : Infinity),
    used: (first, second) => lastUse(second) - lastUse(first),
    failures: (first, second) => second.failCalls - first.failCalls,
  };
  const order = byId("order").value;
  const key = JSON.stringify([query, tag, group, quota, authorization, statusFilter, order]);
  if (sortCache?.snapshot !== snapshot || sortCache.key !== key) {
    if (sorted?.snapshot !== snapshot || sorted.order !== order) {
      sorted = { snapshot, order, rows: snapshot.accounts.slice().sort(sorts[order]) };
    }
    const rows = sorted.rows.filter(row => (!group || row.group === group) && (!tag || row.meta.tags.includes(tag)) &&
      (!quota || (quota === "review" ? needsReview(row) : row.quotaState === quota)) &&
      (!authorization || (authorization === "attention" ? ["expired", "invalid", "identity-mismatch", "reauth-required"].includes(row.auth?.status) : row.auth?.status === authorization)) &&
      (statusFilter === "all" || category(row) === statusFilter) && (!query || (searchIndex.get(row) || indexRow(row)).includes(query)));
    if (!sortCache || rows.length !== sortCache.rows.length || rows.some((row, index) => row !== sortCache.rows[index])) renderMetrics(rows);
    sortCache = { snapshot, key, rows };
  }
  const matches = sortCache.rows;
  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  page = Math.min(page, pages);
  const nextPage = matches.slice((page - 1) * pageSize, page * pageSize);
  if (nextPage.length !== visible.length || nextPage.some((row, index) => row !== visible[index])) {
    visible = nextPage;
    byId("list").replaceChildren(...visible.map(row => {
      const node = recentRows.get(row) || renderRow(row);
      recentRows.delete(row);
      recentRows.set(row, node);
      if (recentRows.size > pageSize * 3) recentRows.delete(recentRows.keys().next().value);
      return node;
    }));
  }
  selected.clear();
  byId("pages").hidden = byId("head").hidden = !visible.length;
  byId("empty").hidden = !!visible.length;
  const registered = snapshot.accounts.length > 0;
  byId("emptyTitle").textContent = registered ? "没有匹配的账号" : "还没有登记账号";
  byId("emptyText").textContent = registered ? "试试其他关键词，或清空当前筛选。" : "批量导入获授权的账号资料，或从本机 GPTFree 号池同步。";
  byId("reset").hidden = !registered;
  byId("total").textContent = `共 ${matches.length} 个账号`;
  byId("page").textContent = `${page} / ${pages}`;
  byId("prev").disabled = page <= 1;
  byId("next").disabled = page >= pages;
  updateSelection();
}
function resetPage() { page = 1; render(); }
function clearFilters() {
  statusFilter = "all";
  byId("search").value = byId("tag").value = byId("group").value = byId("quotaFilter").value = byId("authorizationFilter").value = "";
  page = 1;
}
function display(next) {
  snapshot = next;
  const ready = next.accounts.filter(row => row.provider?.state === "eligible").length;
  byId("poolReadiness").textContent = next.accounts.length ? `已登记 ${next.accounts.length} 个账号 · ${ready} 个具备 Codex 本地调用条件。网页绘图可选中一个启用账号，点击「网页登录并恢复绘图」；接入后请实际出图验证。` : "还没有账号。可先导入账号，再选择官方 Codex 授权或网页登录；两条链路独立检查。";
  recentRows.clear();
  const tags = new Set(snapshot.accounts.flatMap(row => row.meta.tags));
  const current = byId("tag").value;
  byId("tag").replaceChildren(new Option("全部标签", ""), ...Array.from(tags).sort().map(tag => new Option(tag, tag)));
  if (tags.has(current)) byId("tag").value = current;
  byId("overview").hidden = !snapshot.accounts.length && !byId("auto").checked;
  byId("summary").replaceChildren();
  renderSummary();
  render();
  message("warning", snapshot.warning);
  byId("time").textContent = `本地管理库 · ${date(Date.now())} 刷新`;
}
function canRefresh() {
  return byId("auto").checked && !document.hidden && !hasDialog() && !selected.size && !loading && !busy && !expired &&
    snapshot.snapshotId && !byId("list").contains(document.activeElement);
}
async function autoRefresh() {
  if (polling || !canRefresh()) return;
  const previous = snapshot;
  polling = true;
  try {
    const next = await api(`accounts?since=${previous.snapshotId}`);
    if (snapshot !== previous || !canRefresh()) return;
    connected();
    if (next) display(next);
    else byId("time").textContent = `本地管理库 · ${date(Date.now())} 已检查`;
  } catch (error) {
    if (snapshot === previous && !loading) connectionFailure(error);
  } finally {
    polling = false;
  }
}
function stopAutoRefresh() {
  clearInterval(interval);
  interval = null;
  byId("auto").checked = false;
}
function startAutoRefresh() {
  clearInterval(interval);
  interval = null;
  if (byId("auto").checked && !document.hidden && !expired) interval = setInterval(autoRefresh, 30000);
}
let heartbeat, retryDelay = 1000, checking = false, retryRead = false;
function scheduleHeartbeat(delay = 60000) {
  clearTimeout(heartbeat);
  if (!document.hidden && !expired) heartbeat = setTimeout(keepAlive, delay);
}
function connected() {
  message("connection", "");
  retryDelay = 1000;
  scheduleHeartbeat();
}
function connectionFailure(error) {
  if (expired) {
    if (!hasDialog() && !busy && !selected.size && !loading && (snapshot.snapshotId || retryRead)) return location.reload();
    return message("connection", error.message);
  }
  if (!(error instanceof ConnectionError)) {
    stopAutoRefresh();
    message("warning", error.message);
    return scheduleHeartbeat();
  }
  message("connection", "本地连接中断，正在重试…");
  scheduleHeartbeat(retryDelay);
  retryDelay = Math.min(30000, retryDelay * 2);
}
async function keepAlive() {
  if (document.hidden || checking || expired) return;
  if (polling || loading || busy) return scheduleHeartbeat(2000);
  checking = true;
  try {
    await api("ping");
    connected();
    if (retryRead && !hasDialog() && !loading && !busy) await load();
  } catch (error) {
    connectionFailure(error);
  } finally {
    checking = false;
  }
}
async function load(checkChanges = false) {
  if (expired) return location.reload();
  loading = true;
  byId("refresh").disabled = true;
  byId("sync").disabled = byId("add").disabled = true;
  byId("summary").inert = byId("panel").inert = true;
  try {
    const next = await api(checkChanges && snapshot.snapshotId ? `accounts?since=${snapshot.snapshotId}` : "accounts");
    if (next) display(next);
    else {
      message("warning", snapshot.warning);
      byId("time").textContent = `本地管理库 · ${date(Date.now())} 已检查`;
    }
    retryRead = false;
    connected();
    byId("sync").disabled = byId("add").disabled = false;
    byId("summary").inert = byId("panel").inert = false;
  } catch (error) {
    stopAutoRefresh();
    if (expired && snapshot.snapshotId && !hasDialog() && !busy) return location.reload();
    if (!snapshot.snapshotId) {
      byId("overview").hidden = true;
      byId("emptyTitle").textContent = "无法读取账号";
      byId("emptyText").textContent = "请检查本地服务和数据目录后刷新。";
    }
    message("warning", error.message + " 点击刷新重试。");
    retryRead = error instanceof ConnectionError;
    if (retryRead) connectionFailure(error);
    else scheduleHeartbeat();
    byId("time").textContent = snapshot.snapshotId ? "刷新失败 · 显示上次结果，暂不可编辑" : "刷新失败";
  } finally {
    loading = false;
    byId("refresh").disabled = false;
  }
}
function filterHistory() {
  const type = byId("historyType").value;
  const rows = historyRows.filter(row => !type || row.action === type);
  const history = byId("history");
  history.textContent = rows.length ? "" : "暂无操作记录";
  for (const item of rows) {
    const line = element("div");
    const skipped = item.details.skipped ? ` · 跳过 ${item.details.skipped}` : "";
    line.append(element("small", date(item.at)), element("span", labels[item.action]), element("strong", `${item.details.count ?? 0} 项${skipped}`));
    history.append(line);
  }
}
async function showHistory() {
  const request = ++historyRequest;
  const history = byId("history");
  history.textContent = "读取中…";
  try {
    const rows = await api("audit");
    if (request !== historyRequest || action !== "audit" || !modal.open) return;
    historyRows = rows;
    byId("historyType").replaceChildren(new Option("全部操作", ""), ...Array.from(new Set(historyRows.map(row => row.action)), kind => new Option(labels[kind], kind)));
    byId("historyFilter").hidden = !historyRows.length;
    filterHistory();
  } catch (error) {
    if (request !== historyRequest || action !== "audit" || !modal.open) return;
    history.textContent = error.message;
    const retry = element("button", "重试");
    retry.type = "button";
    retry.onclick = showHistory;
    history.append(retry);
  }
}
let fileRequest = 0;
let readingFile = false;
let batch;
let replacement;
function showSample() {
  const list = byId("sampleRows");
  list.replaceChildren();
  if (!byId("sample").open || !batch) return;
  const seen = new Set();
  for (const record of batch.records) {
    if (seen.has(record.email)) continue;
    seen.add(record.email);
    const line = element("div", `${maskedEmail(record.email)} · ${groups[record.group]}`);
    const auth = credentialSummary(record.credentials);
    if (auth.fields.length) line.append(element("small", `加密保存：${auth.fields.map(name => fieldLabels[name]).join(" · ")}`));
    if (record.tags.length) line.append(element("small", record.tags.join(" · ")));
    if (record.note) line.append(element("small", record.note));
    list.append(line);
    if (seen.size === 5) break;
  }
}
function canSubmitImport() {
  return !readingFile && replacement === undefined && !!batch?.records.length && (!batch.errors.length || byId("skipInvalid").checked);
}
function updateImportButton() {
  byId("confirm").disabled = busy || !canSubmitImport();
}
function selectImportLine(line) {
  const input = byId("emails");
  const source = input.value;
  let start = 0;
  for (let current = 1; current < line; current++) start = source.indexOf("\n", start) + 1;
  const end = source.indexOf("\n", start);
  input.focus();
  input.setSelectionRange(start, end < 0 ? source.length : end);
}
function showLocations(id, descriptions, lines) {
  const list = byId(id);
  if (!lines.length) return message(id, descriptions.join("\n"));
  list.hidden = false;
  list.replaceChildren(...descriptions.map((text, index) => {
    const button = element("button", text);
    button.type = "button";
    button.title = "定位到原文";
    button.onclick = () => selectImportLine(lines[index]);
    return button;
  }));
}
function showDuplicates() {
  byId("duplicates").hidden = !batch?.duplicates;
  if (!batch?.duplicates || !byId("duplicates").open) return byId("duplicateRows").replaceChildren();
  const unit = batch.format === "JSON" ? "项" : "行";
  const descriptions = batch.duplicateRows.map(({ line, first }) => `第 ${line} ${unit}重复，保留第 ${first} ${unit}`);
  showLocations("duplicateRows", descriptions, unit === "行" ? batch.duplicateRows.map(row => row.line) : []);
}
byId("duplicates").ontoggle = showDuplicates;
function previewImport() {
  batch = undefined;
  let issues = [];
  let summary = "自动识别格式 · UTF-8 / UTF-16（带 BOM）· 最多 500 条，256 KiB";
  const text = byId("emails").value;
  if (text.trim()) {
    try {
      batch = parseBatch(text, byId("target").value, byId("batchTag").value);
      issues = batch.errors;
      summary = `${batch.format} · 有效 ${batch.records.length - batch.duplicates}（常用 ${batch.counts.normal}，备用 ${batch.counts.burner}）· 含登录资料 ${batch.credentialRows} · 批内重复 ${batch.duplicates} · 错误 ${issues.length}`;
    } catch (error) {
      summary = "请修改内容后再导入";
      issues = [error.message];
    }
  }
  byId("preview").textContent = summary;
  const projection = issues.length && !readingFile && replacement === undefined ? firstColumn(text) : null;
  byId("columnChoice").hidden = !projection;
  byId("columnHint").textContent = projection ? `首列有 ${projection.count} 条邮箱。清理将替换输入框内容，删除注释及其他列，不会立即导入。` : "";
  byId("sample").hidden = !batch?.records.length;
  showSample();
  showDuplicates();
  showLocations("issues", issues, batch?.errorLines ?? []);
  byId("skipRow").hidden = !batch?.records.length || !issues.length;
  updateImportButton();
}
function editImport() {
  fileRequest++;
  readingFile = false;
  replacement = undefined;
  byId("replaceFile").hidden = true;
  byId("skipInvalid").checked = false;
  message("error", "");
  previewImport();
}
async function readImport(files) {
  if (!files.length || busy) return;
  const request = ++fileRequest;
  const file = files[0];
  replacement = undefined;
  byId("replaceFile").hidden = true;
  readingFile = files.length === 1 && file.size <= maxBytes;
  if (!readingFile) {
    previewImport();
    return message("error", "请选择一个不超过 256 KiB 的文件。");
  }
  byId("confirm").disabled = true;
  try {
    const text = decodeFile(await file.arrayBuffer());
    if (request !== fileRequest) return;
    readingFile = false;
    message("error", "");
    if (byId("emails").value.trim()) {
      replacement = text;
      byId("replaceFile").hidden = false;
      previewImport();
      return;
    }
    byId("emails").value = text;
    editImport();
  } catch {
    if (request !== fileRequest) return;
    readingFile = false;
    previewImport();
    message("error", "文件读取失败，请另存为 UTF-8 或带 BOM 的 UTF-16 文本。");
  }
}
byId("emails").oninput = editImport;
byId("keepEmails").onclick = () => {
  if (busy || readingFile || replacement !== undefined) return;
  const input = byId("emails");
  const projection = firstColumn(input.value);
  if (!projection) return;
  input.value = projection.text;
  editImport();
  byId("sample").open = true;
};
byId("replaceFile").onclick = () => {
  if (replacement === undefined || busy) return;
  byId("emails").value = replacement;
  editImport();
};
byId("sample").ontoggle = showSample;
byId("skipInvalid").onchange = updateImportButton;
byId("batchTag").oninput = () => {
  byId("skipInvalid").checked = false;
  message("error", "");
  previewImport();
};
byId("target").onchange = () => { if (action === "import") previewImport(); };
byId("chooseFile").onclick = () => byId("batchFile").click();
byId("batchFile").onchange = event => {
  readImport([...event.target.files]);
  event.target.value = "";
};
const dropzone = byId("dropzone");
function canImportFile() {
  return !busy && !expired && !byId("add").disabled && !byId("maintenanceModal").open && (!modal.open || action === "import");
}
document.ondragover = event => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  const allowed = canImportFile();
  event.dataTransfer.dropEffect = allowed ? "copy" : "none";
  dropzone.classList.toggle("over", allowed && dropzone.contains(event.target));
};
dropzone.ondragleave = () => dropzone.classList.remove("over");
document.ondrop = event => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  dropzone.classList.remove("over");
  if (!canImportFile()) return;
  if (!modal.open) openDialog("import");
  readImport([...event.dataTransfer.files]);
};
function resetEditor() {
  fileRequest++;
  readingFile = false;
  batch = undefined;
  replacement = undefined;
  byId("sample").open = byId("duplicates").open = false;
  byId("duplicateRows").replaceChildren();
  byId("sampleRows").replaceChildren();
  byId("replaceFile").hidden = true;
  byId("skipInvalid").checked = byId("formats").open = byId("confirm").disabled = false;
  byId("updateCredentials").checked = false;
  byId("webSessionHelp").open = false;
  for (const field of byId("editor").querySelectorAll("input, textarea")) field.value = "";
  byId("target").selectedIndex = 0;
  byId("tagMode").selectedIndex = 0;
}
function openDialog(kind, rows = []) {
  action = kind;
  targets = rows.map(row => row.id);
  const intros = {
    import: "导入你拥有或获授权管理的账号。密码、2FA 和令牌会加密保存，列表和操作记录不显示原文。保存不等于已登录或可用。默认不覆盖已有账号。",
    sync: "将读取并解密本机 GPTFree v1 号池，导入新账号及支持的登录资料，不覆盖已有账号，也不写回来源。确认你有权读取后再继续。",
    meta: `${rows[0]?.email} · #${rows[0]?.slot}`,
    tags: `修改选中的 ${rows.length} 条记录。忽略大小写，不改动其他标签或备注。`,
    group: `将选中的 ${rows.length} 条记录移入指定分组。仅影响管理库。`,
    pause: `暂停管理 ${rows.length} 条记录，不会停止原号池调用。`,
    resume: `恢复管理 ${rows.length} 条记录，不会改变原号池状态。`,
    remove: `将永久移除 ${rows.length} 条已暂停记录及其标签、备注。原号池不受影响。`,
    audit: "最近 200 次变更，不记录邮箱和备注。",
  };
  resetEditor();
  byId("title").textContent = labels[kind];
  byId("intro").textContent = intros[kind];
  byId("addresses").hidden = kind !== "import";
  byId("groupLabel").textContent = kind === "import" ? "未指定分组时使用" : "分组";
  byId("destination").hidden = !["group", "import"].includes(kind);
  byId("metadata").hidden = !["meta", "tags"].includes(kind);
  byId("tagOperation").hidden = kind !== "tags";
  byId("noteField").hidden = kind !== "meta";
  byId("historyFilter").hidden = true;
  byId("history").hidden = kind !== "audit";
  byId("confirm").hidden = kind === "audit";
  byId("confirm").className = kind === "remove" ? "destructive" : "primary";
  byId("confirm").textContent = kind === "meta" ? "保存" : `确认${labels[kind]}`;
  byId("cancel").textContent = kind === "audit" ? "关闭" : "取消";
  message("error", "");
  if (kind === "meta") {
    byId("tags").value = rows[0].meta.tags.join("，");
    byId("note").value = rows[0].meta.note;
  }
  if (kind === "audit") showHistory();
  if (kind === "import") previewImport();
  modal.showModal();
  if (kind === "import") byId("emails").focus();
}
function openWebSessionImport() {
  byId("maintenanceModal").close();
  openDialog("import");
  byId("title").textContent = "导入 ChatGPT 网页登录会话";
  byId("intro").textContent = "无需 Codex OAuth。先在官网登录目标账号，再导入该账号的会话 JSON。会按邮箱更新网页凭据，保留已有密码、2FA 和 Codex 令牌。";
  byId("updateCredentials").checked = true;
  byId("webSessionHelp").open = true;
}
byId("webSessionImport").onclick = openWebSessionImport;
byId("maintenanceImportSession").onclick = openWebSessionImport;
for (const [id, url] of [["openChatGPT", "https://chatgpt.com/"], ["openChatGPTSession", "https://chatgpt.com/api/auth/session"]]) {
  byId(id).onclick = () => {
    if (window.parent !== window) window.parent.postMessage({ magpie: 1, method: "url.open", params: { url } }, "*");
    else window.open(url, "_blank", "noopener,noreferrer");
  };
}
byId("confirm").onclick = async () => {
  if (busy || action === "audit") return;
  const data = { revision: snapshot.revision, action };
  if (targets.length) data.ids = targets;
  if (action === "import") {
    if (!canSubmitImport()) return;
    data.emails = JSON.stringify(batch.records);
    data.updateCredentials = byId("updateCredentials").checked;
  }
  if (["group", "import"].includes(action)) data.group = byId("target").value;
  if (action === "meta") Object.assign(data, { tags: byId("tags").value, note: byId("note").value });
  if (action === "tags") Object.assign(data, { tags: byId("tags").value, mode: byId("tagMode").value });
  if (action === "import" && new TextEncoder().encode(JSON.stringify(data)).length > maxBytes) {
    return message("error", "提交内容超过 256 KiB，请分批导入。");
  }
  const invalid = action === "import" ? batch.errors.length : 0;
  busy = byId("confirm").disabled = byId("cancel").disabled = true;
  byId("addresses").inert = byId("destination").inert = true;
  try {
    const result = await api("actions", data);
    modal.close();
    if (action === "import" || action === "sync") clearFilters();
    const providerNotice = result.provider?.state === "synced" ? "供应商连接已同步，请检查模型权限。" :
      result.provider?.state === "empty" ? "没有具备调用授权的启用账号，请点击「添加 / 重新授权账号」。" : "";
    message("notice", `${labels[action]}：变更 ${result.changed} 项${result.updated ? `（更新登录资料 ${result.updated} 项）` : ""}${result.skipped ? `，跳过重复项 ${result.skipped} 条` : ""}${invalid ? `，跳过错误 ${invalid} 条` : ""}。${providerNotice}${result.warning || ""}`);
    await load();
  } catch (error) {
    message("error", error.message);
    if (error instanceof ConnectionError) connectionFailure(error);
  } finally {
    byId("addresses").inert = byId("destination").inert = false;
    busy = byId("confirm").disabled = byId("cancel").disabled = false;
  }
};
modal.oncancel = event => { if (busy) event.preventDefault(); };
modal.onclose = resetEditor;
byId("tags").onkeydown = event => {
  if (event.key === "Enter" && !event.isComposing && !event.repeat) byId("confirm").click();
};
byId("cancel").onclick = () => modal.close();
byId("historyType").onchange = filterHistory;
byId("auto").onchange = () => {
  if (!byId("auto").checked) return stopAutoRefresh();
  startAutoRefresh();
};
document.addEventListener("visibilitychange", () => {
  clearTimeout(heartbeat);
  if (document.hidden) { clearInterval(interval); interval = null; return; }
  startAutoRefresh();
  if (canRefresh()) {
    scheduleHeartbeat();
    autoRefresh();
  } else keepAlive();
});
window.addEventListener("online", keepAlive);
byId("refresh").onclick = () => { message("notice", ""); load(true); };
byId("reset").onclick = () => { clearFilters(); render(); };
byId("prev").onclick = () => { page--; render(); };
byId("next").onclick = () => { page++; render(); };
byId("all").onchange = () => {
  selected.clear();
  if (byId("all").checked) visible.forEach(row => selected.add(row.id));
  updateSelection();
};
byId("clear").onclick = () => { selected.clear(); updateSelection(); };
byId("search").oninput = resetPage;
for (const name of ["order", "group", "tag", "quotaFilter", "authorizationFilter"]) byId(name).onchange = resetPage;
for (const [name, kind] of Object.entries({ add: "import", sync: "sync", audit: "audit" })) byId(name).onclick = () => openDialog(kind);
for (const [name, kind] of Object.entries({ batchTags: "tags", move: "group", pause: "pause", resume: "resume", remove: "remove" })) {
  byId(name).onclick = () => openDialog(kind, visible.filter(row => selected.has(row.id) && (kind === "pause" ? !row.meta.disabled : kind === "resume" ? row.meta.disabled : true)));
}
setupMaintenance({ api, refresh: () => load(true) });
setupProvider({ api });
setupAuthorization({ api, reload: () => load(), notice: text => message("notice", text),
  selection: () => ({ ids: visible.filter(row => selected.has(row.id)).map(row => row.id), revision: snapshot.revision }) });
setupWebLogin({ api, reload: () => load(),
  selection: () => ({ ids: visible.filter(row => selected.has(row.id)).map(row => row.id), revision: snapshot.revision }) });
load();
