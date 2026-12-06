// Search is literal, case-insensitive and accent-insensitive, not a full-text index.
export function foldItemSearch(value: string) {
  return value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
}

// Firestore imports contain either ISO dates or RFC3339 timestamps. Invalid or
// legacy free-form dates do not satisfy a date cutoff, as in the SQL adapter.
export function itemDateTime(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)?$/.test(value)) return NaN;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value.slice(0, 10)) return NaN;
  return time;
}
