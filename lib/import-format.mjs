const columns = new Map([
  ["email", "email"], ["邮箱", "email"], ["邮箱地址", "email"], ["group", "group"], ["分组", "group"],
  ["tags", "tags"], ["标签", "tags"], ["note", "note"], ["备注", "note"],
]);
const groups = new Map([["normal", "normal"], ["常用组", "normal"], ["常用", "normal"],
  ["burner", "burner"], ["备用组", "burner"], ["备用", "burner"]]);
const maxRows = 500;
const rowLimit = "每次可导入 1–500 条记录。";
export const maxBytes = 256 * 1024;

export function maskedEmail(email) {
  const [name, domain] = email.split("@");
  return `${name.length > 2 ? name.slice(0, 2) : ""}***@${domain}`;
}

export function validEmail(email) {
  return typeof email === "string" && email.length <= 254 && !email.includes("----") &&
    /^[a-z0-9._+%-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email);
}

function record(value, fallback) {
  if (typeof value === "string") value = { email: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("需要邮箱或账号资料对象");
  const row = {};
  for (const [name, field] of Object.entries(value)) {
    const key = columns.get(name.trim().toLowerCase());
    if (!key || Object.hasOwn(row, key)) throw new Error("字段重复或不支持，仅允许邮箱、分组、标签和备注");
    row[key] = field;
  }
  if (typeof row.email !== "string" || !validEmail(row.email.trim())) throw new Error("邮箱格式不正确");
  const group = typeof row.group === "string" ? row.group.trim().toLowerCase() : row.group;
  if (group !== undefined && group !== "" && !groups.has(group)) throw new Error("分组应为常用组或备用组");
  if (row.note !== undefined && (typeof row.note !== "string" || row.note.length > 240)) throw new Error("备注须为 240 字以内的文本");
  const tags = row.tags === undefined ? [] : typeof row.tags === "string" ? row.tags.split(/[,，]/) : row.tags;
  if (!Array.isArray(tags) || tags.some(tag => typeof tag !== "string" || /[,，]/.test(tag))) throw new Error("标签须用逗号分隔或使用字符串数组");
  const unique = new Map();
  for (const tag of tags) {
    const label = tag.trim().replace(/\s+/g, " ");
    if (label && !unique.has(label.toLowerCase())) unique.set(label.toLowerCase(), label);
    if (label.length > 24 || unique.size > 12) throw new Error("最多 12 个标签，每个最多 24 字");
  }
  return { email: row.email.trim().toLowerCase(), group: groups.get(group) || fallback, tags: [...unique.values()], note: row.note || "" };
}

function table(text, separator) {
  const rows = [];
  let cells = [], field = "", quoted = false, closed = false, line = 1, start = 1;
  for (let index = 0; index <= text.length; index++) {
    const character = text[index] ?? "\n";
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') { field += '"'; index++; }
        else { quoted = false; closed = true; }
      } else {
        field += character;
        if (character === "\n") line++;
      }
    } else if (character === separator || character === "\n") {
      cells.push(field.trim());
      if (cells.length > maxRows) throw new Error(rowLimit);
      field = "";
      closed = false;
      if (character === "\n") {
        if (cells.some(Boolean) || cells.length > 1) rows.push({ cells, line: start });
        if (rows.length > maxRows + 1) throw new Error(rowLimit);
        start = ++line;
        cells = [];
      }
    } else if (character === '"' && !field && !closed) quoted = true;
    else if (closed || character === '"') throw new Error(`第 ${line} 行引号格式错误。`);
    else field += character;
  }
  if (quoted) throw new Error(`第 ${start} 行引号未闭合。`);
  return rows;
}

function jsonLines(text) {
  const items = [];
  let line = 0;
  for (const entry of text.split("\n")) {
    line++;
    if (!entry.trim()) continue;
    if (items.length >= maxRows) throw new Error(rowLimit);
    try { items.push({ line, value: JSON.parse(entry) }); }
    catch { items.push({ line, error: "JSON 格式错误" }); }
  }
  return { format: "JSONL", items };
}

function decode(text) {
  const first = text.trimStart().split("\n", 1)[0].trimEnd();
  if (/^[\[{]/.test(first)) {
    let json;
    try { json = JSON.parse(text); } catch {
      if (!first.endsWith("}") || first.startsWith("[") || !text.trim().includes("\n")) throw new Error("JSON 格式不正确，请检查括号和逗号。");
      return jsonLines(text);
    }
    if (json && Object.hasOwn(json, "accounts")) {
      if (Object.keys(json).length !== 1 || !Array.isArray(json.accounts)) throw new Error("请仅提供 accounts 数组。");
      json = json.accounts;
    }
    const values = Array.isArray(json) ? json : [json];
    if (values.length > maxRows) throw new Error(rowLimit);
    return { format: "JSON", items: values.map((value, index) => ({ value, line: index + 1 })) };
  }
  const separator = first.match(/[\t,;]/)?.[0] ?? ",";
  const rows = table(text, separator);
  const keys = rows[0]?.cells.map(name => columns.get(name.toLowerCase())) || [];
  if (keys.includes("email")) {
    if (keys.includes(undefined) || new Set(keys).size !== keys.length) throw new Error("表头重复或不支持，仅允许邮箱、分组、标签和备注。");
    return { format: separator === "\t" ? "TSV" : "CSV", items: rows.slice(1).map(({ cells, line }) =>
      cells.length === keys.length ? { line, value: Object.fromEntries(keys.map((key, index) => [key, cells[index]])) } : { line, error: "列数与表头不一致" }) };
  }
  const items = [];
  for (const { cells, line } of rows) {
    if (items.length + cells.length > maxRows) throw new Error(rowLimit);
    for (const value of cells) items.push({ value, line });
  }
  return { format: "TXT", items };
}

export function parseBatch(source, fallback = "normal") {
  if (typeof source !== "string" || !source.trim()) throw new Error("请填写邮箱或选择文件。");
  if (source.length > maxBytes || new TextEncoder().encode(source).length > maxBytes) throw new Error("文件或文本不能超过 256 KiB。");
  const { format, items } = decode(source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"));
  if (!items.length || items.length > maxRows) throw new Error(rowLimit);
  const records = [], errors = [], seen = new Set();
  const counts = { normal: 0, burner: 0 };
  let duplicates = 0;
  for (const item of items) {
    try {
      if (item.error) throw new Error(item.error);
      const row = record(item.value, fallback);
      if (seen.has(row.email)) duplicates++;
      else counts[row.group]++;
      seen.add(row.email);
      records.push(row);
    } catch (error) {
      errors.push(`第 ${item.line} ${format === "JSON" ? "项" : "行"}：${error.message}`);
    }
  }
  return { format, records, errors, duplicates, counts };
}
