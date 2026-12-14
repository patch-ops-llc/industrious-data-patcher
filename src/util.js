export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function isBlank(value) {
  return value === null || value === undefined || String(value).trim() === '';
}

/** Parses a HubSpot property value as a number. Returns null when blank or not numeric. */
export function toNumber(value) {
  if (isBlank(value)) return null;
  const n = Number(String(value).trim());
  return Number.isFinite(n) ? n : null;
}

/**
 * The value as a number when it is written as a plain decimal number
 * ("5999", " 6000 ", "12.5", "-3"), otherwise null. Blank values and text
 * such as "WL-10", "5,999" or "1e3" are not numbers here.
 */
export function plainNumber(value) {
  if (isBlank(value)) return null;
  const text = String(value).trim();
  return /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(text) ? Number(text) : null;
}

/** What a HubSpot record ID looks like: digits only, not starting with 0. */
export const RECORD_ID = /^[1-9]\d{0,18}$/;

export function compareIds(a, b) {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function runStamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}
