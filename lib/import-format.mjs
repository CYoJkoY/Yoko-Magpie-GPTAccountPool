const columns = new Map([
  ["email", "email"], ["emailaddress", "email"], ["mail", "email"], ["邮箱", "email"], ["邮箱地址", "email"],
  ["account", "email"], ["账号", "email"], ["帐号", "email"], ["帳號", "email"], ["账号邮箱", "email"],
  ["电子邮箱", "email"], ["电子邮件", "email"], ["电子邮件地址", "email"], ["郵箱", "email"], ["電子郵件", "email"],
  ["group", "group"], ["groupname", "group"], ["分组", "group"], ["分組", "group"], ["组别", "group"],
  ["tags", "tags"], ["tag", "tags"], ["labels", "tags"], ["标签", "tags"], ["標籤", "tags"],
  ["note", "note"], ["notes", "note"], ["remark", "note"], ["remarks", "note"], ["备注", "note"], ["備註", "note"],
]);
const groups = new Map([["normal", "normal"], ["常用组", "normal"], ["常用組", "normal"], ["常用", "normal"],
  ["burner", "burner"], ["备用组", "burner"], ["備用組", "burner"], ["备用", "burner"], ["備用", "burner"]]);
const maxRows = 500;
const dashSeparator = /-{2,}/;
const fieldSeparator = /[|｜;；\t]|-{2,4}/;
const fieldLabel = /^([^:：=]{1,32})[:：=]\s*/;
const rowLimit = "每次可导入 1–500 条记录。";
export const maxBytes = 256 * 1024;

function column(name) {
  return columns.get(name) ?? columns.get(name.trim().toLowerCase().replace(/[ _-]/g, ""));
}

export function decodeFile(buffer) {
  if (buffer.byteLength > maxBytes) throw new Error("文件不能超过 256 KiB。");
  const bytes = new Uint8Array(buffer);
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? "utf-16le" :
    bytes[0] === 254 && bytes[1] === 255 ? "utf-16be" : "utf-8";
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (text.includes("\0")) throw new Error("请使用文本文件。");
  return text;
}

export function maskedEmail(email) {
  const [name, domain] = email.split("@");
  return `${name.length > 2 ? name.slice(0, 2) : ""}***@${domain}`;
}

export function validEmail(email) {
  return typeof email === "string" && email.length <= 254 && !email.includes("----") &&
    /^[a-z0-9._+%-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email);
}

function record(value, fallback) {
  if (typeof value === "string") {
    const email = listAddress(value.trim());
    if (!validEmail(email)) throw new Error("邮箱格式不正确");
    return { email: email.toLowerCase(), group: fallback, tags: [], note: "" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("需要邮箱或账号资料对象");
  const row = {};
  for (const [name, field] of Object.entries(value)) {
    const key = column(name);
    if (!key || Object.hasOwn(row, key)) throw new Error("字段重复或不支持，仅允许邮箱、分组、标签和备注");
    row[key] = field;
  }
  const email = typeof row.email === "string" ? listAddress(row.email.trim()) : "";
  if (!validEmail(email)) throw new Error("邮箱格式不正确");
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
  return { email: email.toLowerCase(), group: groups.get(group) || fallback, tags: [...unique.values()], note: row.note || "" };
}

function table(text, separator, firstLine) {
  const rows = [];
  const dashes = separator.startsWith("-");
  let cells = [], field = "", quoted = false, closed = false, line = firstLine, start = firstLine;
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
    } else if (character === "\n" || (dashes ? character === "-" && text[index + 1] === "-" : text.startsWith(separator, index))) {
      if (dashes && character === "-") {
        let width = 0;
        while (text[index + width] === "-") width++;
        const repeated = width > 4 && width % separator.length === 0 ? width / separator.length : 1;
        if (width > 4 && repeated === 1) throw new Error(`第 ${line} 行分隔符过长，请使用 2–4 个短横线。`);
        index += width - 1;
        cells.push(field.trim());
        for (let count = 1; count < repeated; count++) cells.push("");
        field = "";
        closed = false;
        continue;
      }
      cells.push(field.trim());
      if (cells.length > maxRows) throw new Error(rowLimit);
      field = "";
      closed = false;
      if (character === "\n") {
        if (cells.some(Boolean) || cells.length > 1) rows.push({ cells, line: start });
        if (rows.length > maxRows + 2) throw new Error(rowLimit);
        start = ++line;
        cells = [];
      }
    } else if (character === '"' && !field.trim() && !closed) quoted = true;
    else if (closed && character === " ") continue;
    else if (closed || character === '"') throw new Error(`第 ${line} 行引号格式错误。`);
    else field += character;
  }
  if (quoted) throw new Error(`第 ${start} 行引号未闭合。`);
  return rows;
}

function jsonLines(lines, start) {
  const items = [];
  for (let index = start; index < lines.length; index++) {
    const entry = lines[index].trim();
    if (ignored(entry)) continue;
    const line = index + 1;
    if (items.length >= maxRows) throw new Error(rowLimit);
    try { items.push({ line, value: JSON.parse(entry) }); }
    catch { items.push({ line, error: "JSON 格式错误" }); }
  }
  return { format: "JSONL", items };
}

function ignored(line) {
  return !line || line.startsWith("#") || line.startsWith("//");
}

function decodeJson(lines, start) {
  let json;
  try { json = JSON.parse(lines.slice(start).join("\n")); }
  catch {
    const first = lines[start].trim();
    if (first.startsWith("{") && first.endsWith("}") && lines.slice(start + 1).some(line => line.trim())) {
      return jsonLines(lines, start);
    }
    throw new Error("JSON 格式不正确，请检查括号和逗号。");
  }
  if (json && typeof json === "object" && !Array.isArray(json)) {
    const wrapper = ["accounts", "records", "items", "data", "emails"].find(key => Object.hasOwn(json, key));
    if (wrapper) {
      if (Object.keys(json).length !== 1 || !Array.isArray(json[wrapper])) throw new Error("JSON 容器只允许一个记录数组。");
      json = json[wrapper];
    }
  }
  const values = Array.isArray(json) ? json : [json];
  if (values.length > maxRows) throw new Error(rowLimit);
  return { format: "JSON", items: values.map((value, index) => ({ value, line: index + 1 })) };
}

function decodeTable(lines, start, separator) {
  const rows = table(lines.slice(start).join("\n"), separator, start + 1);
  const header = rows.shift()?.cells ?? [];
  const pipe = separator === "|" || separator === "｜";
  if (pipe) {
    const leading = header[0] === "", trailing = header.at(-1) === "";
    for (const cells of [header, ...rows.map(row => row.cells)]) {
      if (leading && cells[0] === "") cells.shift();
      if (trailing && cells.at(-1) === "") cells.pop();
    }
  }
  const keys = header.map(column);
  if (!keys.includes("email") || keys.includes(undefined) || new Set(keys).size !== keys.length) {
    throw new Error("表头需包含邮箱，其他列仅支持分组、标签和备注，列名不能重复。");
  }
  let format = separator.length > 1 ? "分隔表" : separator === "\t" ? "TSV" : "CSV";
  if (pipe && rows[0]?.cells.length === keys.length && rows[0].cells.every(cell => /^:?-{3,}:?$/.test(cell))) {
    format = "Markdown";
    rows.shift();
  }
  return { format, items: rows.map(({ cells, line }) =>
    cells.length === keys.length ? { line, value: Object.fromEntries(keys.map((key, index) => [key, cells[index]])) } : { line, error: "列数与表头不一致" }) };
}

function listAddress(value) {
  if (!/["<:＠．]/.test(value)) return value;
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1);
  return value.replace(/^mailto:/i, "").replace(/[＠．]/g, mark => mark === "＠" ? "@" : ".");
}

export function firstColumn(source) {
  if (source.length > maxBytes || new TextEncoder().encode(source).length > maxBytes) return null;
  const lines = source.split(/\r\n?|\n/);
  const addresses = [];
  let trimmed = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (ignored(line)) continue;
    if (addresses.length === maxRows) return null;
    const separator = /-{2,}|[\t|｜,，;；]/.exec(line);
    const first = (separator ? line.slice(0, separator.index) : line).trim();
    const rest = separator ? line.slice(separator.index + separator[0].length) : "";
    const email = listAddress(first);
    if (!validEmail(email)) return null;
    if (rest.includes("@")) return null;
    if (separator) trimmed++;
    addresses.push(email);
  }
  return trimmed ? { text: addresses.join("\n"), count: addresses.length } : null;
}

function labeledRow(parts, line) {
  const value = {};
  for (const raw of parts) {
    const part = raw.trim();
    const label = part.match(fieldLabel);
    const key = label && column(label[1]);
    if (!key || Object.hasOwn(value, key)) return { line, error: "每项都需要不同的字段名：邮箱、分组、标签或备注" };
    value[key] = part.slice(label[0].length).trim();
  }
  return { line, value };
}

function decodeList(lines, start) {
  const items = [];
  let labeled = false;
  for (let index = start; index < lines.length; index++) {
    let entry = lines[index].trim();
    if (ignored(entry)) continue;
    const line = index + 1;
    if (items.length >= maxRows) throw new Error(rowLimit);
    if (validEmail(entry)) {
      items.push({ line, email: entry });
      continue;
    }
    entry = entry.replace(/^(?:[-*•]\s+|\d{1,4}[.)、]\s+)/, "");
    const label = entry.match(fieldLabel);
    if (label && column(label[1])) {
      const parts = entry.split(fieldSeparator, 5);
      if (column(label[1]) !== "email" || parts.slice(1).some(part => fieldLabel.test(part.trim()))) {
        labeled = true;
        items.push(labeledRow(parts, line));
        continue;
      }
      entry = entry.slice(label[0].length);
    }
    if (dashSeparator.test(entry) && !validEmail(entry) && !/[\s,，;；、|｜]/.test(entry)) {
      items.push({ line, error: "短横线分隔的多列资料需有表头或逐项标注字段名。请先移除登录资料。" });
      continue;
    }
    const values = entry.split(/[\s,，;；、|｜]+/, maxRows + 2).filter(Boolean).map(listAddress);
    if (items.length + values.length > maxRows) throw new Error(rowLimit);
    if (!values.length || !values.every(validEmail)) {
      items.push({ line, error: "此行需全部为邮箱；含分组、标签或备注时请加表头。" });
    } else {
      for (const email of values) items.push({ email, line });
    }
  }
  return { format: labeled ? "字段文本" : "TXT", items };
}

function decode(text) {
  const lines = text.split("\n");
  const start = lines.findIndex(line => !ignored(line.trim()));
  if (start < 0) throw new Error("未找到记录，请检查空行或注释。");
  const first = lines[start].trim();
  if (/^[\[{]/.test(first)) return decodeJson(lines, start);
  const directive = lines[start].trimStart().match(/^sep=([,;|\t])$/i);
  if (directive) return decodeTable(lines, start + 1, directive[1]);
  const delimiter = /[\t,，;；|｜]/;
  if (validEmail(first)) return decodeList(lines, start);
  const separator = first.match(dashSeparator)?.[0];
  if (separator && !first.includes("@") && !fieldLabel.test(first) && first.split(dashSeparator, 6).some(field => column(field))) {
    if (separator.length > 4) throw new Error("表头请使用 2–4 个短横线作为分隔符。");
    return decodeTable(lines, start, separator);
  }
  const fields = first.split(delimiter, maxRows + 2);
  if (fields.some(field => column(field.trim().replace(/^"(.*)"$/, "$1")))) {
    return decodeTable(lines, start, first.match(delimiter)?.[0] ?? ",");
  }
  return decodeList(lines, start);
}

export function parseBatch(source, fallback = "normal", batchTag = "") {
  if (typeof source !== "string" || !source.trim()) throw new Error("请填写邮箱或选择文件。");
  if (source.length > maxBytes || new TextEncoder().encode(source).length > maxBytes) throw new Error("文件或文本不能超过 256 KiB。");
  const tag = batchTag.trim().replace(/\s+/g, " ");
  if (tag.length > 24 || /[,，]/.test(tag)) throw new Error("批次标签限 24 字，不能包含逗号。");
  const { format, items } = decode(source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"));
  if (!items.length || items.length > maxRows) throw new Error(rowLimit);
  const records = [], errors = [], errorLines = [], seen = new Map(), duplicateRows = [];
  const counts = { normal: 0, burner: 0 };
  for (const item of items) {
    try {
      if (item.error) throw new Error(item.error);
      const row = item.email ? { email: item.email.toLowerCase(), group: fallback, tags: [], note: "" } : record(item.value, fallback);
      if (tag && !row.tags.some(label => label.toLowerCase() === tag.toLowerCase())) {
        if (row.tags.length >= 12) throw new Error("添加批次标签后超过 12 个标签");
        row.tags.push(tag);
      }
      if (seen.has(row.email)) duplicateRows.push({ line: item.line, first: seen.get(row.email) });
      else {
        counts[row.group]++;
        seen.set(row.email, item.line);
      }
      records.push(row);
    } catch (error) {
      if (format !== "JSON") errorLines.push(item.line);
      errors.push(`第 ${item.line} ${format === "JSON" ? "项" : "行"}：${error.message}`);
    }
  }
  return { format, records, errors, errorLines, duplicates: duplicateRows.length, duplicateRows, counts };
}
