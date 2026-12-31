const byId = id => document.getElementById(id);
const searchIndex = new WeakMap();
const icons = {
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
const labels = { import: "登记账号", sync: "本机同步", meta: "编辑标签与备注", group: "调整分组", pause: "暂停管理", resume: "恢复管理", remove: "移除记录", audit: "操作记录" };
const categories = { all: "全部账号", good: "良好", attention: "需关注", unknown: "暂无数据", paused: "已暂停" };
const category = row => Object.hasOwn(categories, row.health.level) ? row.health.level : "attention";
const pageSize = 25;
const selected = new Set();
const modal = byId("modal");
const pageKey = document.querySelector('meta[name="page-key"]').content;
let snapshot = { accounts: [] };
let sortCache;
let visible = [];
let statusFilter = "all";
let page = 1;
let action;
let targets;
let busy = false;
let expired = false;
function indexRow(row) {
  const value = [row.email, `#${row.slot}`, row.meta.note, ...row.meta.tags].join("\u0000").toLowerCase();
  searchIndex.set(row, value);
  return value;
}

function date(value) {
  return value ? new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }) : "未检查";
}
async function api(path, data) {
  const headers = { "X-GPTFree-Session": pageKey };
  if (data) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(`api/${path}`, { method: data ? "POST" : "GET", headers, credentials: "omit", body: JSON.stringify(data) });
  } catch {
    throw new Error("本地服务未连接，请检查插件状态并刷新列表。");
  }
  if (response.status === 401) expired = true;
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "读取失败，请刷新重试。");
  return result;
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
  const health = element("div", "", "health");
  const { level, score, reasons } = row.health;
  health.append(element("span", `${levels[level]}${score === null ? "" : ` · ${score}`}`, `badge ${level}`));
  if (reasons.length) health.append(element("small", reasons.map(item => item.label).join("、")));
  const quota = element("div", "", "quota");
  quota.append(element("strong", row.imageQuota === null ? "—" : `${row.imageQuota} 次`), element("small", date(row.quotaCheckedAt)));
  const calls = element("div", `${row.successCalls} / ${row.failCalls}`, "calls");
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
  const sorts = {
    recent: (first, second) => Date.parse(second.addedAt) - Date.parse(first.addedAt),
    checked: (first, second) => (Date.parse(second.quotaCheckedAt) || 0) - (Date.parse(first.quotaCheckedAt) || 0),
    health: (first, second) => (first.health.score ?? Infinity) - (second.health.score ?? Infinity),
    quota: (first, second) => (first.imageQuota ?? Infinity) - (second.imageQuota ?? Infinity),
  };
  const order = byId("order").value;
  const key = JSON.stringify([query, tag, group, statusFilter, order]);
  if (sortCache?.snapshot !== snapshot || sortCache.key !== key) {
    const rows = snapshot.accounts.filter(row => (!group || row.group === group) && (!tag || row.meta.tags.includes(tag)) &&
      (statusFilter === "all" || category(row) === statusFilter) && (!query || (searchIndex.get(row) || indexRow(row)).includes(query)));
    sortCache = { snapshot, key, rows: rows.sort(sorts[order]) };
  }
  const matches = sortCache.rows;
  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  page = Math.min(page, pages);
  visible = matches.slice((page - 1) * pageSize, page * pageSize);
  selected.clear();
  byId("list").replaceChildren(...visible.map(renderRow));
  byId("pages").hidden = byId("head").hidden = !visible.length;
  byId("empty").hidden = !!visible.length;
  const registered = snapshot.accounts.length > 0;
  byId("emptyTitle").textContent = registered ? "没有匹配的账号" : "还没有登记账号";
  byId("emptyText").textContent = registered ? "试试其他关键词，或清空当前筛选。" : "登记邮箱，或从本机 GPTFree 号池同步已有账号。";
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
  byId("search").value = byId("tag").value = byId("group").value = "";
  page = 1;
}
async function load() {
  if (expired) return location.reload();
  byId("refresh").disabled = true;
  byId("sync").disabled = byId("add").disabled = true;
  byId("summary").inert = byId("panel").inert = true;
  try {
    snapshot = await api("accounts");
    const tags = new Set(snapshot.accounts.flatMap(row => row.meta.tags));
    const current = byId("tag").value;
    byId("tag").replaceChildren(new Option("全部标签", ""), ...Array.from(tags).sort().map(tag => new Option(tag, tag)));
    if (tags.has(current)) byId("tag").value = current;
    byId("summary").replaceChildren();
    renderSummary();
    render();
    message("warning", snapshot.warning);
    byId("time").textContent = `本地管理库 · ${date(Date.now())} 刷新`;
    byId("sync").disabled = byId("add").disabled = false;
    byId("summary").inert = byId("panel").inert = false;
  } catch (error) {
    snapshot = { accounts: [] };
    byId("tag").replaceChildren(new Option("全部标签", ""));
    byId("summary").replaceChildren();
    render();
    message("warning", error.message + " 点击刷新重试。");
    byId("time").textContent = "刷新失败";
    byId("emptyTitle").textContent = "无法读取账号";
    byId("emptyText").textContent = "请检查本地服务和数据目录后刷新。";
  } finally {
    byId("refresh").disabled = false;
  }
}
async function showHistory() {
  const history = byId("history");
  history.textContent = "读取中…";
  try {
    const rows = await api("audit");
    history.textContent = rows.length ? "" : "暂无操作记录";
    for (const item of rows) {
      const line = element("div");
      line.append(element("small", date(item.at)), element("span", labels[item.action]), element("strong", `${item.details.count ?? 0} 项`));
      history.append(line);
    }
  } catch (error) {
    history.textContent = error.message;
    const retry = element("button", "重试");
    retry.type = "button";
    retry.onclick = showHistory;
    history.append(retry);
  }
}
function resetEditor() {
  for (const field of byId("editor").querySelectorAll("input, textarea")) field.value = "";
  byId("target").selectedIndex = 0;
}
function openDialog(kind, rows = []) {
  action = kind;
  targets = rows.map(row => row.id);
  const intros = {
    import: "仅登记本人或获授权管理的邮箱。请勿输入密码、令牌或验证码。",
    sync: "将读取并解密本机 GPTFree v1 号池，仅登记新邮箱和分组，不覆盖已登记内容，也不会写回原号池。确认你有权读取后再继续。",
    meta: `${rows[0]?.email} · #${rows[0]?.slot}`,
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
  byId("destination").hidden = !["group", "import"].includes(kind);
  byId("metadata").hidden = kind !== "meta";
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
  modal.showModal();
}
byId("confirm").onclick = async () => {
  if (busy || action === "audit") return;
  const data = { revision: snapshot.revision, action };
  if (targets.length) data.ids = targets;
  if (action === "import") data.emails = byId("emails").value;
  if (["group", "import"].includes(action)) data.group = byId("target").value;
  if (action === "meta") Object.assign(data, { tags: byId("tags").value, note: byId("note").value });
  busy = byId("confirm").disabled = byId("cancel").disabled = true;
  try {
    const result = await api("actions", data);
    modal.close();
    if (action === "import" || action === "sync") clearFilters();
    message("notice", `${labels[action]}：变更 ${result.changed} 项${result.skipped ? `，跳过重复项 ${result.skipped} 条` : ""}。${result.warning || ""}`);
    await load();
  } catch (error) {
    message("error", error.message);
  } finally {
    busy = byId("confirm").disabled = byId("cancel").disabled = false;
  }
};
modal.oncancel = event => { if (busy) event.preventDefault(); };
modal.onclose = resetEditor;
byId("tags").onkeydown = event => {
  if (event.key === "Enter" && !event.isComposing && !event.repeat) byId("confirm").click();
};
byId("cancel").onclick = () => modal.close();
byId("refresh").onclick = () => { message("notice", ""); load(); };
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
for (const name of ["order", "group", "tag"]) byId(name).onchange = resetPage;
for (const [name, kind] of Object.entries({ add: "import", sync: "sync", audit: "audit" })) byId(name).onclick = () => openDialog(kind);
for (const [name, kind] of Object.entries({ move: "group", pause: "pause", resume: "resume", remove: "remove" })) {
  byId(name).onclick = () => openDialog(kind, visible.filter(row => selected.has(row.id) && (kind === "pause" ? !row.meta.disabled : kind === "resume" ? row.meta.disabled : true)));
}
load();
