const MAX_NOTE_LENGTH = 240;
const MAX_TAGS = 12;
const MAX_TAG_LENGTH = 24;

function normalizeTag(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_TAG_LENGTH);
}

export function normalizeAccountTags(value) {
  const source = Array.isArray(value) ? value : String(value || "").split(/[,，]/);
  const tags = [];
  for (const item of source) {
    const tag = normalizeTag(item);
    if (!tag || tags.some((existing) => existing.toLowerCase() === tag.toLowerCase())) continue;
    tags.push(tag);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

export function normalizeAccountMeta(value) {
  const source = value && typeof value === "object" ? value : {};
  const note = typeof source.note === "string"
    ? source.note.replace(/\r\n?/g, "\n").trim().slice(0, MAX_NOTE_LENGTH)
    : "";
  return {
    note,
    tags: normalizeAccountTags(source.tags),
    disabled: source.disabled === true,
    disabledAt: source.disabled === true && typeof source.disabledAt === "string" && source.disabledAt
      ? source.disabledAt
      : null,
  };
}

export function mergeAccountMeta(existing, patch) {
  const current = normalizeAccountMeta(existing);
  if (!patch || typeof patch !== "object") return current;
  const next = { ...current };
  if (Object.prototype.hasOwnProperty.call(patch, "note")) {
    next.note = normalizeAccountMeta({ note: patch.note }).note;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "tags")) {
    next.tags = normalizeAccountTags(patch.tags);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "disabled")) {
    if (patch.disabled === true) {
      next.disabled = true;
      next.disabledAt = current.disabledAt || new Date().toISOString();
    } else {
      next.disabled = false;
      next.disabledAt = null;
    }
  }
  return normalizeAccountMeta(next);
}

export function isAccountDisabled(account) {
  return account?.meta?.disabled === true;
}

export const ACCOUNT_META_LIMITS = Object.freeze({
  note: MAX_NOTE_LENGTH,
  tags: MAX_TAGS,
  tag: MAX_TAG_LENGTH,
});
