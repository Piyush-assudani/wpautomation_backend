// Record-level merge for the Gaushala management state.
//
// The whole management state is saved as one JSON document. A device with an old
// copy (offline, stale tab, failed sync) used to overwrite the server and wipe out
// records other people had added. This merge makes that impossible:
//   * a record (object with an `id`) that exists on the server but is missing from
//     the incoming copy is KEPT, unless the incoming copy carries a tombstone for it
//     in `deletedRecords` (written by the app only when someone really deletes it);
//   * when both copies have the same record, the one with the newer `_ts` stamp wins.

const SKIP_KEYS = new Set(["auditLogs", "deletedRecords", "currentUser"]);
const MAX_TOMBSTONES = 5000;

function isRecordArray(arr) {
  return (
    Array.isArray(arr) &&
    arr.length > 0 &&
    arr.every((r) => r && typeof r === "object" && !Array.isArray(r) && r.id !== undefined && r.id !== null && r.id !== "")
  );
}

function tombKey(collection, id) {
  return `${collection}::${String(id)}`;
}

function mergeTombstones(a, b) {
  const map = new Map();
  for (const t of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    if (!t || !t.collection || t.id === undefined || t.id === null) continue;
    const key = tombKey(t.collection, t.id);
    if (!map.has(key)) map.set(key, t);
  }
  const list = Array.from(map.values());
  list.sort((x, y) => (Number(y.at) || 0) - (Number(x.at) || 0));
  return list.slice(0, MAX_TOMBSTONES);
}

// A tombstone removes a record only if the record was not changed after the deletion
// (a record restored from a backup gets a fresh _ts and therefore survives old tombstones).
function isDeleted(tombMap, name, rec) {
  const at = tombMap.get(tombKey(name, rec.id));
  if (at === undefined) return false;
  return (Number(rec._ts) || 0) <= at;
}

function mergeCollection(name, base, incoming, tombMap, stats) {
  const baseArr = Array.isArray(base) ? base : [];
  const incArr = Array.isArray(incoming) ? incoming : [];
  // Only object records with ids can be merged safely; otherwise trust the incoming copy
  const baseOk = baseArr.length === 0 || isRecordArray(baseArr);
  const incOk = incArr.length === 0 || isRecordArray(incArr);
  if (!baseOk || !incOk) return incoming === undefined ? base : incoming;
  if (baseArr.length === 0 && incArr.length === 0) return incoming === undefined ? base : incoming;

  const baseById = new Map(baseArr.map((r) => [String(r.id), r]));
  const seen = new Set();
  const out = [];

  for (const rec of incArr) {
    const id = String(rec.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const prev = baseById.get(id);
    const winner = prev && (Number(prev._ts) || 0) > (Number(rec._ts) || 0) ? prev : rec;
    if (winner === prev) stats.keptNewer += 1;
    if (isDeleted(tombMap, name, winner)) continue;
    out.push(winner);
  }

  for (const rec of baseArr) {
    const id = String(rec.id);
    if (seen.has(id)) continue;
    seen.add(id);
    if (isDeleted(tombMap, name, rec)) continue;
    out.push(rec);
    stats.restored += 1;
    stats.restoredBy[name] = (stats.restoredBy[name] || 0) + 1;
  }
  return out;
}

function mergeManagementState(base, incoming) {
  const stats = { restored: 0, keptNewer: 0, restoredBy: {} };
  if (!base || typeof base !== "object") return { data: incoming, stats };
  if (!incoming || typeof incoming !== "object") return { data: base, stats };

  const tombstones = mergeTombstones(incoming.deletedRecords, base.deletedRecords);
  const tombMap = new Map(tombstones.map((t) => [tombKey(t.collection, t.id), Number(t.at) || Number.MAX_SAFE_INTEGER]));

  const result = { ...base, ...incoming };
  const keys = new Set([...Object.keys(base), ...Object.keys(incoming)]);
  for (const key of keys) {
    if (SKIP_KEYS.has(key)) continue;
    if (Array.isArray(base[key]) || Array.isArray(incoming[key])) {
      result[key] = mergeCollection(key, base[key], incoming[key], tombMap, stats);
    }
  }

  // Audit log: union by id so no device drops entries written by another
  if (Array.isArray(base.auditLogs) || Array.isArray(incoming.auditLogs)) {
    const seen = new Set();
    const merged = [];
    for (const a of [...(incoming.auditLogs || []), ...(base.auditLogs || [])]) {
      const k = a && a.id ? `${a.id}|${a.timestamp || ""}` : JSON.stringify(a);
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(a);
    }
    result.auditLogs = merged.slice(0, 300);
  }

  result.deletedRecords = tombstones;
  if (!result.schemaVersion) result.schemaVersion = 2;
  return { data: result, stats };
}

module.exports = { mergeManagementState, isRecordArray };
