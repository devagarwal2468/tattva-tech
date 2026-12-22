// Small, dependency-free helpers for validating and escaping untrusted input.

// Coerce a request value to a trimmed string. Objects/arrays (e.g. `{ "$ne": "" }`
// sent to try a NoSQL injection) become '' instead of reaching a Mongo query.
export const str = (value, maxLength = 10000) => {
  if (typeof value === 'number' || typeof value === 'boolean') value = String(value);
  if (typeof value !== 'string') return '';
  // Browsers send line breaks in multipart forms (the admin editors, the careers form) as CRLF.
  // Stored text always uses "\n" so lengths, previews and edits behave the same everywhere.
  return value.replace(/\r\n?/g, '\n').trim().slice(0, maxLength);
};

// Like str(), but a value longer than maxLength is an error (HTTP 400) instead of being cut off.
export const text = (value, maxLength, label = 'This field') => {
  const s = str(value, Infinity);
  if (s.length > maxLength) {
    throw Object.assign(new Error(`${label} is too long (maximum ${maxLength} characters).`), { status: 400 });
  }
  return s;
};

// Linear-time email check (the old /^\w+([.-]?\w+)*@.../ pattern could hang the
// server on crafted input — catastrophic backtracking — and rejected TLDs longer than 3 letters).
export const isValidEmail = (value) =>
  typeof value === 'string' &&
  value.length <= 254 &&
  /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[A-Za-z]{2,24}$/.test(value);

export const isValidPhone = (value) =>
  typeof value === 'string' && /^[+()\-.\s\d]{7,20}$/.test(value) && (value.match(/\d/g) || []).length >= 7;

// Only http(s) links are accepted, so `javascript:` URLs can never end up in an <a href>.
export const safeHttpUrl = (value) => {
  const s = str(value, 2048);
  if (!s) return '';
  try {
    const url = new URL(s);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
};

// Escape text before putting it into an HTML email.
export const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// Build a case-insensitive "contains" RegExp from user text without letting the
// text act as a regex (prevents ReDoS / regex injection in admin search boxes).
export const searchRegex = (value) => {
  const s = str(value, 100);
  if (!s) return null;
  return new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
};

// "true"/true -> true, "false"/false -> false, anything else -> undefined
export const bool = (value) => {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
};

// Accept an array, a JSON array string, or a comma/newline separated string.
export const stringList = (input, separator = /[,\n]/, maxItems = 30, maxLength = 300) => {
  let list = [];
  if (Array.isArray(input)) {
    list = input;
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        list = trimmed.split(separator);
      }
    } else {
      list = trimmed.split(separator);
    }
  }
  const items = list.map((item) => str(item, maxLength)).filter(Boolean);
  if (items.length > maxItems) {
    throw Object.assign(new Error(`Too many list items (maximum ${maxItems}).`), { status: 400 });
  }
  return items;
};

// Copy only the allowed keys from a request body (stops mass-assignment of _id, createdAt, …).
export const pick = (source, keys) => {
  const out = {};
  for (const key of keys) {
    if (source && Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      out[key] = source[key];
    }
  }
  return out;
};
