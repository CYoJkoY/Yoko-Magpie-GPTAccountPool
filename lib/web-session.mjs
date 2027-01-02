const sessionName = "__Secure-next-auth.session-token";
const invalid = () => new Error("网页浏览器会话格式无效；需要 ChatGPT 的 Cookie 和原浏览器 User-Agent，不能包含其他网站的登录资料");
const sessionCookie = name => name === sessionName || /^__Secure-next-auth\.session-token\.\d+$/.test(name);

export function normalizeWebSession(raw) {
  let value;
  try { value = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { throw invalid(); }
  if (!value || !Array.isArray(value.cookies) || !value.cookies.length || value.cookies.length > 100 ||
    typeof value.userAgent !== "string" || !/^[\x20-\x7e]{1,1024}$/.test(value.userAgent)) throw invalid();
  const seen = new Set();
  const cookies = value.cookies.map(cookie => {
    if (!cookie || typeof cookie.name !== "string" || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,256}$/.test(cookie.name) ||
      typeof cookie.value !== "string" || cookie.value.length > 16384 || /[^\x21-\x3a\x3c-\x7e]|[\\]/.test(cookie.value) ||
      !["chatgpt.com", ".chatgpt.com"].includes(cookie.domain) || typeof cookie.path !== "string" ||
      !/^\/[\x21-\x7e]{0,1023}$/.test(cookie.path) || !Number.isFinite(cookie.expires) ||
      (cookie.expires !== -1 && (cookie.expires < 0 || cookie.expires > 8640000000000)) ||
      (cookie.secure !== undefined && typeof cookie.secure !== "boolean")) throw invalid();
    const key = JSON.stringify([cookie.name, cookie.domain, cookie.path]);
    if (seen.has(key)) throw invalid();
    seen.add(key);
    return { name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path,
      expires: cookie.expires, secure: cookie.secure !== false };
  });
  const text = JSON.stringify({ cookies, userAgent: value.userAgent });
  if (text.length > 32768) throw invalid();
  return text;
}

export function webSessionHeaders(credentials, path, now = Date.now()) {
  const headers = new Headers();
  let cookies = [];
  if (credentials.webSession) {
    const session = JSON.parse(normalizeWebSession(credentials.webSession));
    headers.set("User-Agent", session.userAgent);
    cookies = session.cookies.filter(cookie => (cookie.expires === -1 || cookie.expires * 1000 > now) &&
      (path === cookie.path || path.startsWith(cookie.path.endsWith("/") ? cookie.path : `${cookie.path}/`)))
      .sort((first, second) => second.path.length - first.path.length);
    const device = cookies.find(cookie => cookie.name === "oai-did");
    if (device && /^[A-Za-z0-9_-]{1,128}$/.test(device.value)) headers.set("OAI-Device-Id", device.value);
  }
  if (path === "/api/auth/session" && credentials.sessionToken && !cookies.some(cookie => sessionCookie(cookie.name))) {
    if (!/^[A-Za-z0-9._~-]{1,32768}$/.test(credentials.sessionToken)) throw invalid();
    cookies.push({ name: sessionName, value: credentials.sessionToken });
  }
  if (cookies.length) headers.set("Cookie", cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "));
  return headers;
}

export function renewableWebSession(credentials, now = Date.now()) {
  try {
    const cookie = webSessionHeaders(credentials, "/api/auth/session", now).get("cookie") || "";
    return cookie.split("; ").some(part => sessionCookie(part.slice(0, part.indexOf("="))));
  } catch { return false; }
}
