import { basename, dirname, join, resolve } from 'node:path';
import { statSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';

import {
  bytesEqualAscii, decodeCounter, decodeVarint, fields, readTimestampMs, scanFields, utf8Slice,
} from './cli-hud-proto.mjs';

const CACHE_VERSION = 7;
const IDENTITY_INDEX_VERSION = 1;
const SUBAGENT_CONCURRENCY = 16;
const FOLD_WINDOW_MS = 60_000;
const ACTIVE_WRITE_THROTTLE_MS = 2_500;
const DISCOVERY_TTL_MS = 3_000;
const CLEANUP_INTERVAL_MS = 10 * 60_000;
const ORPHAN_TMP_MAX_AGE_MS = 10 * 60_000;
const MEMORY_CACHE_LIMIT = 64;
const MAX_INCREMENTAL_OPEN_STEPS = 500;

// CortexStepStatus terminal values: DONE(3), INVALID(4), CLEARED(5),
// CANCELED(6), ERROR(7), HALTED(10), INTERRUPTED(12).
// Non-terminal: UNSPECIFIED(0), PENDING(1), RUNNING(2), GENERATING(8), WAITING(9), QUEUED(11).
const TERMINAL_STEP_STATUSES = new Set([3, 4, 5, 6, 7, 10, 12]);
const CHAT_CHECKPOINT_FIELDS = new Set([4, 9]);
const FILE_EDIT_TYPE_URL = 'type.googleapis.com/exa.cortex.core.tools.FileEdit';

const discoveryMemoryCache = new Map();
const metricsMemoryCache = new Map();
const cacheDirLastCleanup = new Map();
let sqliteDatabaseSyncPromise = null;

function cacheFileStateSync(path) {
  try {
    const info = statSync(path, {bigint:true, throwIfNoEntry:false});
    return info ? {ino:info.ino, size:info.size, mtimeNs:info.mtimeNs} : null;
  } catch { return null; }
}

function sameCacheFileState(a, b) {
  return Boolean(a && b && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs);
}

function cloneSnapshot(snapshot) {
  if (!snapshot) return undefined;
  return {
    ...snapshot,
    context:snapshot.context ? {...snapshot.context} : empty().context,
    edits:snapshot.edits ? {...snapshot.edits} : null,
  };
}

function getDatabaseSync() {
  return (sqliteDatabaseSyncPromise ??= import('node:sqlite').then(mod => mod.DatabaseSync));
}

function openReadOnlyDb(DatabaseSync, path, { begin = false, mmap = true } = {}) {
  const database = new DatabaseSync(path, {readOnly:true});
  const pragmas = mmap
    ? 'PRAGMA query_only = ON; PRAGMA mmap_size = 268435456; PRAGMA temp_store = MEMORY;'
    : 'PRAGMA query_only = ON;';
  database.exec(begin ? `${pragmas} BEGIN` : pragmas);
  return database;
}

function setBounded(map, key, value) {
  if (map.size >= MEMORY_CACHE_LIMIT && !map.has(key)) map.clear();
  map.set(key, value);
}

const empty = () => ({context:{used:null, window:null, compactAt:null, isEstimate:false}, input:null, output:null,
  cacheRead:null, cacheHitRate:null, tps:null, ttftMs:null, samples:0,
  edits:{files:null, added:null, removed:null}, activeMs:null, isActive:null, subagentMetrics:null});
const sameFileState = (a, b) => a === b || Boolean(a && b && a.size === b.size && a.modified === b.modified);
const sameStamp = (a, b) => Boolean(a && b && a.path === b.path && sameFileState(a.main, b.main) && sameFileState(a.wal, b.wal));

function mergeIntervals(intervals) {
  intervals.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [start, end] of intervals) {
    if (end <= start) continue;
    const previous = merged.at(-1);
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function sumIntervals(intervals) {
  let total = 0;
  for (const [start, end] of intervals) total += end - start;
  return total;
}

// Partition sorted disjoint intervals into those ending at or before `cutoff`
// (folded into scalar ms) and those ending after `cutoff` (kept in tail).
function foldMergedIntervals(merged, cutoff) {
  if (!merged.length || !Number.isFinite(cutoff)) {
    return {foldedMs:0, kept:merged, watermark:null};
  }
  let split = 0, foldedMs = 0;
  while (split < merged.length && merged[split][1] <= cutoff) {
    foldedMs += merged[split][1] - merged[split][0];
    split++;
  }
  if (split === 0) return {foldedMs:0, kept:merged, watermark:null};
  return {foldedMs, kept:merged.slice(split), watermark:merged[split - 1][1]};
}

function pruneIntervalsUpTo(intervals, watermark) {
  if (watermark === null || !intervals.length) return intervals;
  let split = 0;
  while (split < intervals.length && intervals[split][1] <= watermark) split++;
  return split === 0 ? intervals : intervals.slice(split);
}

function filterIntervalsAfter(intervals, watermark) {
  if (watermark === null || !intervals.length) return intervals;
  const result = [];
  for (const [start, end] of intervals) {
    if (end <= watermark) continue;
    result.push([start < watermark ? watermark : start, end]);
  }
  return result;
}

async function cleanupCacheDir(cacheDir, now) {
  try {
    const entries = await readdir(cacheDir);
    const candidates = entries.filter(name => name.endsWith('.tmp') || name.endsWith('.db.identity.json'));
    if (!candidates.length) return;
    await mapConcurrent(candidates, SUBAGENT_CONCURRENCY, async name => {
      const fullPath = join(cacheDir, name);
      try {
        if (name.endsWith('.db.identity.json')) {
          await unlink(fullPath);
          return;
        }
        const info = await stat(fullPath);
        if (now - info.mtimeMs >= ORPHAN_TMP_MAX_AGE_MS) await unlink(fullPath);
      } catch { /* Ignore concurrent writer races or already-removed files. */ }
    });
  } catch { /* Best-effort cache directory maintenance. */ }
}

async function mapConcurrent(items, limit, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({length:Math.min(limit, items.length)}, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function writeJsonAtomic(filePath, value) {
  const temporary = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const body = JSON.stringify(value);
  try {
    await writeFile(temporary, body, {mode:0o600});
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(dirname(filePath), {recursive:true, mode:0o700});
    await writeFile(temporary, body, {mode:0o600});
  }
  const writtenState = cacheFileStateSync(temporary);
  try { await rename(temporary, filePath); }
  catch (error) { await unlink(temporary).catch(() => {}); throw error; }
  return writtenState;
}

// Parse step.metadata selectively into a reused mutable record with zero allocations.
// toolKind: 0 = other/none, 1 = 'schedule', 2 = 'edit_file' | 'write_file'.
function parseStepMeta(bytes, out) {
  out.created = null;
  out.started = null;
  out.completed = null;
  out.generated = null;
  out.has9 = false;
  out.has4 = false;
  out.toolKind = 0;
  if (!(bytes instanceof Uint8Array)) return;
  scanFields(bytes, 0, bytes.length, (number, wire, s, e) => {
    if (number === 1) {
      if (out.created === null && wire === 2) out.created = readTimestampMs(bytes, s, e);
    } else if (number === 32) {
      if (out.started === null && wire === 2) out.started = readTimestampMs(bytes, s, e);
    } else if (number === 8) {
      if (out.completed === null && wire === 2) out.completed = readTimestampMs(bytes, s, e);
    } else if (number === 7) {
      if (out.generated === null && wire === 2) out.generated = readTimestampMs(bytes, s, e);
    } else if (number === 4) {
      if (!out.has4) {
        out.has4 = true;
        if (wire === 2) {
          let gotName = false;
          scanFields(bytes, s, e, (tn, tw, ts, te) => {
            if (!gotName && tn === 2) {
              gotName = true;
              if (tw === 2) {
                if (bytesEqualAscii(bytes, ts, te, 'schedule')) out.toolKind = 1;
                else if (bytesEqualAscii(bytes, ts, te, 'edit_file') || bytesEqualAscii(bytes, ts, te, 'write_file')) {
                  out.toolKind = 2;
                }
              }
            }
          });
        }
      }
    } else if (number === 9) {
      out.has9 = true;
    }
  });
}

function scanPackedLastStep(bytes, start, end, currentLast) {
  let last = currentLast, index = 0, multiplier = 1;
  for (let i = start; i < end; i++) {
    const byte = bytes[i];
    index += (byte & 127) * multiplier;
    if (byte & 128) multiplier *= 128;
    else { last = index; index = 0; multiplier = 1; }
  }
  return last;
}

function checkpointOrderScalar(lastStep, hasStart, startCheckpoint, checkpoint) {
  if (!checkpoint) return 1;
  if (lastStep !== null) return Math.sign(lastStep - checkpoint.idx);
  if (!hasStart) return 0;
  return typeof startCheckpoint === 'number' && startCheckpoint >= checkpoint.checkpointIndex ? 1 : -1;
}

function scanStartMessage(bytes, start, end) {
  let hasFields = false, gotCheckpoint = false, startCheckpoint = 0;
  let gotContext = false, gotCompactAt = false, compactAt = null;
  scanFields(bytes, start, end, (number, wire, s, e) => {
    hasFields = true;
    if (number === 2 && !gotCheckpoint) {
      gotCheckpoint = true;
      if (wire === 0) {
        const raw = decodeVarint(bytes, s, e);
        startCheckpoint = typeof raw === 'number' ? raw : null;
      } else {
        startCheckpoint = null;
      }
    } else if (number === 10 && !gotContext) {
      gotContext = true;
      if (wire === 2) {
        scanFields(bytes, s, e, (cn, cw, cs, ce) => {
          if (!gotCompactAt && cn === 4) {
            gotCompactAt = true;
            if (cw === 0) compactAt = decodeVarint(bytes, cs, ce);
          }
        });
      }
    }
  });
  if (!hasFields) return {hasStart:false, compactAt:undefined, startCheckpoint:null};
  return {hasStart:true, compactAt:gotCompactAt ? compactAt : null, startCheckpoint};
}

function parseGenRow(row) {
  const data = row.data;
  if (!(data instanceof Uint8Array)) return null;
  let hasChat = false, chatStart = -1, chatEnd = -1, lastStep = null;
  scanFields(data, 0, data.length, (number, wire, s, e) => {
    if (number === 1) {
      if (!hasChat) {
        hasChat = true;
        if (wire === 2) { chatStart = s; chatEnd = e; }
      }
    } else if (number === 2) {
      // step_indices identifies the trajectory steps of one model call. Go normally
      // writes packed uint32s, but the protobuf wire format also permits unpacked ones.
      if (wire === 0) {
        const value = decodeVarint(data, s, e);
        if (typeof value === 'number') lastStep = value;
      } else if (wire === 2) {
        lastStep = scanPackedLastStep(data, s, e, lastStep);
      }
    }
  });
  if (!hasChat) return null; // CortexStepGeneratorMetadata.chat_model

  let firstUsageStart = -1, firstUsageEnd = -1, gotFirstUsage = false;
  let retryUsageStart = -1, retryUsageEnd = -1;
  let hasStart = false, compactAt = undefined, startCheckpoint = null, gotStart = false;
  let ttftMs = null, streamingMs = null;

  if (chatStart >= 0) {
    scanFields(data, chatStart, chatEnd, (number, wire, s, e) => {
      if (number === 4) {
        if (!gotFirstUsage) {
          gotFirstUsage = true;
          if (wire === 2) { firstUsageStart = s; firstUsageEnd = e; }
        }
      } else if (number === 17) {
        // Match Desktop modelMetrics: the last retry that reported usage wins.
        if (wire === 2) {
          let found = false;
          scanFields(data, s, e, (rn, rw, rs, re) => {
            if (!found && rn === 2) {
              found = true;
              if (rw === 2) { retryUsageStart = rs; retryUsageEnd = re; }
            }
          });
        }
      } else if (number === 9) {
        if (!gotStart) {
          gotStart = true;
          if (wire === 2) ({hasStart, compactAt, startCheckpoint} = scanStartMessage(data, s, e));
        }
      } else if (number === 11) {
        if (ttftMs === null && wire === 2) ttftMs = readTimestampMs(data, s, e);
      } else if (number === 12) {
        if (streamingMs === null && wire === 2) streamingMs = readTimestampMs(data, s, e);
      }
    });
  }

  const uStart = retryUsageStart >= 0 ? retryUsageStart : firstUsageStart;
  const uEnd = retryUsageStart >= 0 ? retryUsageEnd : firstUsageEnd;
  if (uStart < 0) return {hasUsage:false, hasStart, compactAt, lastStep, startCheckpoint};

  let inTokens = 0, outTokens = 0, cacheCreate = 0, cached = 0;
  let has2 = false, has3 = false, has4 = false, has5 = false;
  scanFields(data, uStart, uEnd, (number, wire, s, e) => {
    if (number === 2 && !has2) { has2 = true; if (wire === 0) inTokens = decodeCounter(data, s, e); else throw new Error('Invalid CLI metric counter'); }
    else if (number === 3 && !has3) { has3 = true; if (wire === 0) outTokens = decodeCounter(data, s, e); else throw new Error('Invalid CLI metric counter'); }
    else if (number === 4 && !has4) { has4 = true; if (wire === 0) cacheCreate = decodeCounter(data, s, e); else throw new Error('Invalid CLI metric counter'); }
    else if (number === 5 && !has5) { has5 = true; if (wire === 0) cached = decodeCounter(data, s, e); else throw new Error('Invalid CLI metric counter'); }
  });
  const used = has2 || has4 || has5 ? inTokens + cacheCreate + cached : null;
  const sample = streamingMs > 0 && ttftMs !== null && outTokens > 0
    ? {tps:outTokens * 1000 / (ttftMs + streamingMs), ttftMs} : null;
  return {hasUsage:true, hasStart, compactAt, lastStep, startCheckpoint, inTokens, outTokens, cached, used, sample};
}

function findPreviousChatForCheckpoint(database, checkpoint) {
  for (const row of database.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC').iterate()) {
    const data = row.data;
    if (!(data instanceof Uint8Array)) continue;
    let hasChat = false, chatStart = -1, chatEnd = -1, lastStep = null;
    scanFields(data, 0, data.length, (number, wire, s, e) => {
      if (number === 1 && !hasChat) {
        hasChat = true;
        if (wire === 2) { chatStart = s; chatEnd = e; }
      } else if (number === 2) {
        if (wire === 0) {
          const value = decodeVarint(data, s, e);
          if (typeof value === 'number') lastStep = value;
        } else if (wire === 2) {
          lastStep = scanPackedLastStep(data, s, e, lastStep);
        }
      }
    });
    if (!hasChat) continue;
    let hasStart = false, startCheckpoint = null, gotStart = false;
    if (chatStart >= 0) {
      scanFields(data, chatStart, chatEnd, (number, wire, s, e) => {
        if (number === 9 && !gotStart) {
          gotStart = true;
          if (wire === 2) ({hasStart, startCheckpoint} = scanStartMessage(data, s, e));
        }
      });
    }
    if (checkpointOrderScalar(lastStep, hasStart, startCheckpoint, checkpoint) < 0) {
      return chatStart >= 0 ? fields(data.subarray(chatStart, chatEnd), CHAT_CHECKPOINT_FIELDS) : new Map();
    }
  }
  return null;
}

function parseCheckpointCandidate(stepPayload) {
  if (!(stepPayload instanceof Uint8Array)) return null;
  let cpStart = -1, cpEnd = -1;
  scanFields(stepPayload, 0, stepPayload.length, (number, wire, s, e) => {
    if (cpStart < 0 && number === 30 && wire === 2) { cpStart = s; cpEnd = e; }
  });
  if (cpStart < 0) return null;
  let hasAny = false, gotIndex = false, checkpointIndex = 0, gotIntent = false, intentOnly = false;
  scanFields(stepPayload, cpStart, cpEnd, (number, wire, s, e) => {
    hasAny = true;
    if (number === 1 && !gotIndex) {
      gotIndex = true;
      if (wire === 0) checkpointIndex = decodeCounter(stepPayload, s, e);
      else throw new Error('Invalid CLI metric counter');
    } else if (number === 9 && !gotIntent) {
      gotIntent = true;
      if (wire === 0) intentOnly = Boolean(decodeVarint(stepPayload, s, e));
      else intentOnly = true;
    }
  });
  if (!hasAny || intentOnly) return null;
  return checkpointIndex;
}

function parseFileEdit(stepPayload) {
  if (!(stepPayload instanceof Uint8Array)) return null;
  let editStart = -1, editEnd = -1, matchedType = false;
  let got140 = false;
  scanFields(stepPayload, 0, stepPayload.length, (n140, w140, s140, e140) => {
    if (got140 || n140 !== 140 || w140 !== 2) return;
    got140 = true;
    let got2 = false;
    scanFields(stepPayload, s140, e140, (n2, w2, s2, e2) => {
      if (got2 || n2 !== 2 || w2 !== 2) return;
      got2 = true;
      let got6 = false;
      scanFields(stepPayload, s2, e2, (n6, w6, s6, e6) => {
        if (got6 || n6 !== 6 || w6 !== 2) return;
        got6 = true;
        let gotType = false, gotVal = false;
        scanFields(stepPayload, s6, e6, (np, wp, sp, ep) => {
          if (np === 1 && !gotType) {
            gotType = true;
            if (wp === 2) matchedType = bytesEqualAscii(stepPayload, sp, ep, FILE_EDIT_TYPE_URL);
          } else if (np === 2 && !gotVal) {
            gotVal = true;
            if (wp === 2) { editStart = sp; editEnd = ep; }
          }
        });
      });
    });
  });
  if (!matchedType) return null;
  if (editStart < 0) return {known:false};
  let pathStart = -1, pathEnd = -1, gotPath = false;
  let has4 = false, added = 0, removed = 0;
  scanFields(stepPayload, editStart, editEnd, (number, wire, s, e) => {
    if (number === 2 && !gotPath) {
      gotPath = true;
      if (wire === 2) { pathStart = s; pathEnd = e; }
    } else if (number === 4 && !has4) {
      has4 = true;
      if (wire === 2) {
        let got1 = false, got2 = false;
        scanFields(stepPayload, s, e, (sn, sw, ss, se) => {
          if (sn === 1 && !got1) {
            got1 = true;
            if (sw === 0) added = decodeCounter(stepPayload, ss, se);
            else throw new Error('Invalid CLI metric counter');
          } else if (sn === 2 && !got2) {
            got2 = true;
            if (sw === 0) removed = decodeCounter(stepPayload, ss, se);
            else throw new Error('Invalid CLI metric counter');
          }
        });
      }
    }
  });
  if (pathStart < 0 || pathStart === pathEnd || !has4) return {known:false};
  return {known:true, path:utf8Slice(stepPayload, pathStart, pathEnd), added, removed};
}

function parseIdentityBlob(data) {
  let parent = null, gotParent = false, subagent = false, fork = false, gotFork = false;
  if (data instanceof Uint8Array) {
    scanFields(data, 0, data.length, (number, wire, s, e) => {
      if (number === 5 && !gotParent) {
        gotParent = true;
        if (wire === 2) parent = utf8Slice(data, s, e);
      } else if (number === 8) {
        subagent = true;
      } else if (number === 16 && !gotFork) {
        gotFork = true;
        if (wire === 0) fork = decodeCounter(data, s, e) !== 0;
        else throw new Error('Invalid CLI metric counter');
      }
    });
  }
  return {parent, subagent, fork};
}

function readIdentityFromDatabase(database, path, knownCascadeId = undefined) {
  try {
    const cascadeId = knownCascadeId !== undefined
      ? knownCascadeId
      : database.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 1').get()?.cascade_id;
    if (!cascadeId) return null;
    const row = database.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
    const {parent, subagent, fork} = parseIdentityBlob(row?.data);
    return {
      identity:{id:cascadeId, path, parent, subagent, fork},
      confirmed:row !== undefined,
    };
  } catch { return null; }
}

function readMetrics(database, previous, needCascadeId = false) {
  let trajectoryId = null, cascadeId = undefined;
  try {
    if (needCascadeId) {
      try {
        const metaRow = database.prepare('SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 1').get();
        trajectoryId = metaRow?.trajectory_id ?? null;
        cascadeId = metaRow?.cascade_id ?? null;
      } catch {
        // Minimal test fixtures may have only cascade_id or only trajectory_id.
        try { cascadeId = database.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 1').get()?.cascade_id ?? null; }
        catch { /* ignore */ }
        try { trajectoryId = database.prepare('SELECT trajectory_id FROM trajectory_meta LIMIT 1').get()?.trajectory_id ?? null; }
        catch { /* ignore */ }
      }
    } else {
      trajectoryId = database.prepare('SELECT trajectory_id FROM trajectory_meta LIMIT 1').get()?.trajectory_id ?? null;
    }
  } catch { /* Minimal fixtures may omit trajectory_meta. */ }

  let incremental = Boolean(previous?.cursor);
  let openRows = [];
  if (incremental) {
    const prevCursor = previous.cursor;
    const maxStepIdx = database.prepare('SELECT MAX(idx) AS maxIdx FROM steps').get()?.maxIdx ?? null;
    const maxGenIdx = database.prepare('SELECT MAX(idx) AS maxIdx FROM gen_metadata').get()?.maxIdx ?? null;
    if (trajectoryId && prevCursor.trajectoryId && trajectoryId !== prevCursor.trajectoryId) incremental = false;
    else if ((maxStepIdx ?? -1) < prevCursor.stepWatermark) incremental = false;
    else if (prevCursor.genCommitted && (maxGenIdx ?? -1) < prevCursor.genCommitted.beforeIdx) incremental = false;
    else if (prevCursor.openSteps?.length > MAX_INCREMENTAL_OPEN_STEPS) incremental = false;
    else if (prevCursor.openSteps?.length) {
      const placeholders = prevCursor.openSteps.map(() => '?').join(',');
      openRows = database.prepare(`SELECT idx, step_type, status, metadata FROM steps WHERE idx IN (${placeholders}) ORDER BY idx`)
        .all(...prevCursor.openSteps);
      if (openRows.length !== prevCursor.openSteps.length) incremental = false;
    }
  }

  let hasSteps = incremental ? Boolean(previous.cursor.hasSteps) : false;
  let stepWatermark = incremental ? previous.cursor.stepWatermark : -1;
  let editsKnown = incremental ? previous.cursor.editsKnown !== false : true;
  let editAdded = incremental ? previous.cursor.editAdded ?? 0 : 0;
  let editRemoved = incremental ? previous.cursor.editRemoved ?? 0 : 0;
  let checkpoint = incremental && previous.cursor.checkpoint ? {...previous.cursor.checkpoint} : null;
  const baseIntervals = incremental && Array.isArray(previous.intervals) ? previous.intervals : [];
  const files = new Set(incremental && Array.isArray(previous.editFiles) ? previous.editFiles : []);

  const newIntervals = [], editIndices = [], checkpointCandidates = [], nextOpenSteps = [];
  let pendingSchedule = false, pendingWork = false;
  let openStepMinStart = null, hasUndatedOpenStep = false;
  const stepMeta = {created:null, started:null, completed:null, generated:null, has9:false, has4:false, toolKind:0};

  const consumeStep = row => {
    hasSteps = true;
    if (row.idx > stepWatermark) stepWatermark = row.idx;
    parseStepMeta(row.metadata, stepMeta);
    const {created, started, completed, generated, has9, has4, toolKind} = stepMeta;
    if (row.status === 2) {
      if (toolKind === 1) pendingSchedule = true;
      else pendingWork = true;
    }
    if (!TERMINAL_STEP_STATUSES.has(row.status)) {
      nextOpenSteps.push(row.idx);
      if (row.step_type !== 23 && toolKind !== 1) {
        const stepStart = created !== null && started !== null ? Math.min(created, started) : (created ?? started);
        if (stepStart !== null) {
          openStepMinStart = openStepMinStart === null ? stepStart : Math.min(openStepMinStart, stepStart);
        } else {
          hasUndatedOpenStep = true;
        }
      }
    }
    if (row.step_type === 132 && row.status === 3 && toolKind === 2) {
      editIndices.push(row.idx);
    }
    if (row.step_type === 23 && row.status === 3) checkpointCandidates.push(row.idx);
    // A model's creation-to-generation interval includes TTFT. Tools use their
    // execution timestamps, keeping permission and human input waits out.
    if (has9 && created !== null && generated !== null && generated >= created) newIntervals.push([created, generated]);
    if (has4 && toolKind !== 1 && started !== null && completed !== null && completed >= started) {
      newIntervals.push([started, completed]);
    }
  };

  if (incremental) {
    for (let i = 0; i < openRows.length; i++) consumeStep(openRows[i]);
    const stepRows = database.prepare('SELECT idx, step_type, status, metadata FROM steps WHERE idx > ? ORDER BY idx').all(stepWatermark);
    for (let i = 0; i < stepRows.length; i++) consumeStep(stepRows[i]);
  } else {
    const stepRows = database.prepare('SELECT idx, step_type, status, metadata FROM steps ORDER BY idx').all();
    for (let i = 0; i < stepRows.length; i++) consumeStep(stepRows[i]);
  }

  let checkpointRow = null;
  if (checkpointCandidates.length) {
    checkpointCandidates.sort((a, b) => b - a);
    const readCheckpoint = database.prepare('SELECT idx, metadata, step_payload FROM steps WHERE idx = ?');
    for (const index of checkpointCandidates) {
      if (checkpoint && index <= checkpoint.idx) break;
      const row = readCheckpoint.get(index);
      const checkpointIndex = parseCheckpointCandidate(row?.step_payload);
      if (checkpointIndex !== null) {
        checkpoint = {idx:row.idx, checkpointIndex, estimatedUsed:null};
        checkpointRow = row;
        break;
      }
    }
  }

  const prevCommitted = incremental ? previous.cursor.genCommitted : null;
  const acc = prevCommitted ? {
    generators:prevCommitted.generators, input:prevCommitted.input, output:prevCommitted.output,
    cacheRead:prevCommitted.cacheRead, recentSamples:[...prevCommitted.recentSamples],
    lastCompactAt:prevCommitted.lastCompactAt, lastMeasured:prevCommitted.lastMeasured,
  } : {generators:0, input:0, output:0, cacheRead:0, recentSamples:[], lastCompactAt:null, lastMeasured:null};

  const applyGen = parsed => {
    if (!parsed) return;
    if (parsed.compactAt !== undefined) acc.lastCompactAt = parsed.compactAt;
    if (!parsed.hasUsage) return;
    acc.generators++;
    acc.input += parsed.inTokens + parsed.cached;
    acc.output += parsed.outTokens;
    acc.cacheRead += parsed.cached;
    if (parsed.sample) {
      acc.recentSamples.push(parsed.sample);
      if (acc.recentSamples.length > 10) acc.recentSamples.shift();
    }
    if (parsed.used !== null &&
        checkpointOrderScalar(parsed.lastStep, parsed.hasStart, parsed.startCheckpoint, checkpoint) > 0) {
      acc.lastMeasured = {used:parsed.used, lastStep:parsed.lastStep,
        hasStart:parsed.hasStart, startCheckpoint:parsed.startCheckpoint};
    }
  };

  let nextGenCommitted = prevCommitted;
  const genRows = prevCommitted
    ? database.prepare('SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx').all(prevCommitted.beforeIdx)
    : database.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all();
  if (genRows.length) {
    let tailRow = null;
    for (let i = 0; i < genRows.length; i++) {
      if (tailRow !== null) applyGen(tailRow.parsed);
      const row = genRows[i];
      tailRow = {idx:row.idx, parsed:parseGenRow(row)};
    }
    if (tailRow !== null) {
      // Keep the latest row uncommitted so in-place streaming/retry updates
      // can re-read only that tail row without double-counting prior history.
      nextGenCommitted = {
        beforeIdx:tailRow.idx, generators:acc.generators, input:acc.input, output:acc.output,
        cacheRead:acc.cacheRead, recentSamples:[...acc.recentSamples],
        lastCompactAt:acc.lastCompactAt, lastMeasured:acc.lastMeasured,
      };
      applyGen(tailRow.parsed);
    }
  }

  const snapshot = empty();
  snapshot.context.compactAt = acc.lastCompactAt;
  if (acc.lastMeasured &&
      checkpointOrderScalar(acc.lastMeasured.lastStep, acc.lastMeasured.hasStart, acc.lastMeasured.startCheckpoint, checkpoint) > 0) {
    snapshot.context.used = acc.lastMeasured.used;
  }
  let needsCheckpointEstimate = false;
  if (checkpoint && snapshot.context.used === null) {
    snapshot.context.isEstimate = true;
    if (checkpoint.estimatedUsed === null) needsCheckpointEstimate = true;
    else snapshot.context.used = checkpoint.estimatedUsed;
  }
  if (acc.generators) {
    Object.assign(snapshot, {input:acc.input, output:acc.output, cacheRead:acc.cacheRead,
      cacheHitRate:acc.input > 0 ? acc.cacheRead / acc.input : null});
    const replies = acc.recentSamples;
    snapshot.samples = replies.length;
    if (replies.length) {
      snapshot.tps = replies.reduce((sum, value) => sum + value.tps, 0) / replies.length;
      snapshot.ttftMs = replies.reduce((sum, value) => sum + value.ttftMs, 0) / replies.length;
    }
  }

  // The stored step_payload is a full Step. Generic(140).result(2).payload(6)
  // is an Any; only a successful tools.FileEdit provides authoritative stats.
  if (editIndices.length) {
    const readEdit = database.prepare('SELECT step_payload FROM steps WHERE idx = ?');
    for (let i = 0; i < editIndices.length; i++) {
      const row = readEdit.get(editIndices[i]);
      const parsed = parseFileEdit(row?.step_payload);
      if (!parsed) continue;
      if (!parsed.known) { editsKnown = false; continue; }
      files.add(parsed.path);
      editAdded += parsed.added;
      editRemoved += parsed.removed;
    }
  }
  if (hasSteps) {
    snapshot.activeMs = 0;
    if (editsKnown) snapshot.edits = {files:files.size, added:editAdded, removed:editRemoved};
  }
  const intervals = newIntervals.length
    ? mergeIntervals(baseIntervals.length ? [...baseIntervals, ...newIntervals] : newIntervals)
    : baseIntervals;
  const rolledBack = Boolean(previous?.cursor) && !incremental;
  const cursor = {trajectoryId, stepWatermark, hasSteps, openSteps:nextOpenSteps,
    openStepMinStart, hasUndatedOpenStep, editsKnown,
    editAdded, editRemoved, checkpoint, genCommitted:nextGenCommitted};
  return {snapshot, intervals, editFiles:hasSteps && editsKnown ? [...files] : null,
    waiting:pendingSchedule && !pendingWork, cursor, rolledBack,
    needsCheckpointEstimate, checkpointRow, cascadeId};
}

function fileStateSync(path) {
  try {
    const value = statSync(path, {throwIfNoEntry:false});
    return value ? {size:value.size, modified:value.mtimeMs} : null;
  } catch { return null; }
}

function databaseStampSync(path) {
  const main = fileStateSync(path);
  return main ? {path, main, wal:fileStateSync(path + '-wal')} : null;
}

function registerConfirmedIdentity(index, name, identity) {
  index.files[name] = identity.id;
  delete index.pending[name];
  if (identity.parent && identity.subagent && !identity.fork) {
    const list = index.subagents[identity.parent] ?? [];
    if (!list.some(entry => entry.file === name)) {
      list.push({id:identity.id, file:name});
      index.subagents[identity.parent] = list;
    }
  }
}

async function probeDatabaseIdentity(filePath, stamp) {
  let database;
  try {
    const DatabaseSync = await getDatabaseSync();
    database = openReadOnlyDb(DatabaseSync, filePath, {mmap:false});
    return {stamp, result:readIdentityFromDatabase(database, filePath)};
  } catch { return {stamp, result:null}; }
  finally { database?.close(); }
}

async function discoverSubagents(mainPath, cacheDir, mainProbe, now, prevDiscovery, ttlMs = DISCOVERY_TTL_MS) {
  const folder = dirname(mainPath);
  let folderStat = null;
  try { folderStat = statSync(folder, {bigint:true, throwIfNoEntry:false}); } catch { folderStat = null; }
  const folderMtime = folderStat ? String(folderStat.mtimeNs) : null;

  if ((!mainProbe || prevDiscovery?.mainConfirmed) && prevDiscovery && prevDiscovery.folder === folder &&
      folderMtime !== null && prevDiscovery.folderMtime === folderMtime &&
      !prevDiscovery.hasPending && Array.isArray(prevDiscovery.children) &&
      typeof prevDiscovery.scannedAt === 'number' &&
      now >= prevDiscovery.scannedAt && now - prevDiscovery.scannedAt < ttlMs) {
    return {
      children:prevDiscovery.children.map(entry => ({id:entry.id, file:entry.file, path:join(folder, entry.file)})),
      discovery:prevDiscovery,
    };
  }

  const indexPath = cacheDir && join(cacheDir, 'identity-index.json');
  const [entries, savedText] = await Promise.all([
    readdir(folder),
    indexPath ? readFile(indexPath, 'utf8').catch(() => null) : Promise.resolve(null),
  ]);

  let index = null, dirty = false;
  if (savedText) {
    try {
      const parsed = JSON.parse(savedText);
      if (parsed?.version === IDENTITY_INDEX_VERSION && parsed.folder === folder &&
          parsed.files && parsed.subagents && parsed.pending) {
        index = parsed;
      }
    } catch { /* Rebuild corrupted identity index cleanly. */ }
  }
  if (!index) {
    index = {version:IDENTITY_INDEX_VERSION, folder, files:{}, subagents:{}, pending:{}};
    dirty = true;
  }

  const dbNames = new Set();
  for (const name of entries) if (name.endsWith('.db')) dbNames.add(name);

  const removed = new Set();
  for (const name of Object.keys(index.files)) {
    if (!dbNames.has(name)) { delete index.files[name]; removed.add(name); dirty = true; }
  }
  for (const name of Object.keys(index.pending)) {
    if (!dbNames.has(name)) { delete index.pending[name]; dirty = true; }
  }
  if (removed.size) {
    for (const [parentId, list] of Object.entries(index.subagents)) {
      const kept = list.filter(entry => !removed.has(entry.file));
      if (kept.length !== list.length) {
        if (kept.length) index.subagents[parentId] = kept;
        else delete index.subagents[parentId];
        dirty = true;
      }
    }
  }

  const mainName = basename(mainPath);
  if (mainProbe && dbNames.has(mainName) && !Object.hasOwn(index.files, mainName)) {
    if (mainProbe.result?.confirmed) {
      registerConfirmedIdentity(index, mainName, mainProbe.result.identity);
      dirty = true;
    } else if (mainProbe.stamp) {
      const prevPending = index.pending[mainName];
      const nextIdentity = mainProbe.result?.identity ?? prevPending?.identity ?? null;
      if (!prevPending || !sameStamp(prevPending.stamp, mainProbe.stamp) || prevPending.identity?.id !== nextIdentity?.id) {
        index.pending[mainName] = {stamp:mainProbe.stamp, identity:nextIdentity};
        dirty = true;
      }
    }
  }

  const toProbe = [];
  for (const name of dbNames) {
    if (!Object.hasOwn(index.files, name) && !Object.hasOwn(index.pending, name)) {
      toProbe.push({name, filePath:join(folder, name), stamp:null});
    }
  }
  for (const name of Object.keys(index.pending)) {
    if (mainProbe && name === mainName) continue;
    const filePath = join(folder, name);
    const stamp = databaseStampSync(filePath);
    if (stamp && !sameStamp(stamp, index.pending[name]?.stamp)) {
      toProbe.push({name, filePath, stamp});
    }
  }

  if (toProbe.length) {
    const probed = await mapConcurrent(toProbe, SUBAGENT_CONCURRENCY, async item => {
      const stamp = item.stamp ?? databaseStampSync(item.filePath);
      if (!stamp) return {name:item.name, stamp:null, result:null};
      const outcome = await probeDatabaseIdentity(item.filePath, stamp);
      return {name:item.name, ...outcome};
    });
    for (const {name, stamp, result} of probed) {
      if (result?.confirmed) {
        registerConfirmedIdentity(index, name, result.identity);
        dirty = true;
      } else if (stamp) {
        const prevPending = index.pending[name];
        const nextIdentity = result?.identity ?? prevPending?.identity ?? null;
        if (!prevPending || !sameStamp(prevPending.stamp, stamp) || prevPending.identity?.id !== nextIdentity?.id) {
          index.pending[name] = {stamp, identity:nextIdentity};
          dirty = true;
        }
      }
    }
  }

  if (indexPath && dirty) {
    try { await writeJsonAtomic(indexPath, index); }
    catch { /* Discovery can continue without the optional identity index. */ }
  }

  const hasPending = Object.keys(index.pending).length > 0;
  const mainConfirmed = Object.hasOwn(index.files, mainName);
  const rootId = index.files[mainName] ?? index.pending[mainName]?.identity?.id ?? mainProbe?.result?.identity?.id ?? null;
  if (!rootId) {
    return {children:null, discovery:{folder, folderMtime, scannedAt:now, hasPending, mainConfirmed, children:null}};
  }

  const known = new Set([rootId]), children = [];
  // Parent references also describe forks and inherited context. The subagents
  // adjacency map includes only confirmed SubagentSpec non-fork children.
  for (let i = 0, parents = [rootId]; i < parents.length; i++) {
    for (const childEntry of index.subagents[parents[i]] ?? []) {
      if (known.has(childEntry.id)) continue;
      known.add(childEntry.id); parents.push(childEntry.id);
      children.push({id:childEntry.id, file:childEntry.file, path:join(folder, childEntry.file)});
    }
  }
  return {
    children,
    discovery:{folder, folderMtime, scannedAt:now, hasPending, mainConfirmed,
      children:children.map(({id, file}) => ({id, file}))},
  };
}

function isEmptyAggregate(aggregate) {
  return Boolean(aggregate && aggregate.metrics === null &&
    Array.isArray(aggregate.intervals) && aggregate.intervals.length === 0 &&
    Array.isArray(aggregate.editFiles) && aggregate.editFiles.length === 0 &&
    aggregate.added === 0 && aggregate.removed === 0 &&
    (!aggregate.children || Object.keys(aggregate.children).length === 0));
}

function compactChildSummary(entry) {
  return {
    stamp:entry.stamp,
    input:entry.input, output:entry.output, cacheRead:entry.cacheRead,
    samples:entry.samples, tps:entry.tps, ttftMs:entry.ttftMs,
    activeMs:entry.activeMs, added:entry.added, removed:entry.removed,
    hasActivity:entry.hasActivity ?? (entry.activeMs !== null && Boolean(entry.intervals)),
    hasEdits:entry.hasEdits ?? (Boolean(entry.editFiles) && entry.added !== null && entry.removed !== null),
    openStepMinStart:entry.openStepMinStart ?? null,
    hasUndatedOpenStep:Boolean(entry.hasUndatedOpenStep),
  };
}

function hasLegacyChildArrays(children) {
  for (const entry of Object.values(children ?? {})) {
    if (Object.hasOwn(entry, 'intervals') || Object.hasOwn(entry, 'editFiles')) return true;
  }
  return false;
}

async function readCachedEditFiles(item, cacheDir, now) {
  if (cacheDir) {
    try {
      const raw = await readFile(join(cacheDir, `${item.file}.metrics.json`), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed?.version === CACHE_VERSION && sameStamp(parsed.stamp, item.stamp) && Array.isArray(parsed.editFiles)) {
        return parsed.editFiles;
      }
    } catch { /* Fall back to reading child database. */ }
  }
  const value = await collectCliHudMetrics({
    databasePath:item.path, cacheDir, now, includeSubagents:false, _includeFacts:true, _stamp:item.stamp,
  });
  return value._facts?.editFiles ?? null;
}

async function readFullDbIntervals(path) {
  let database;
  try {
    const DatabaseSync = await getDatabaseSync();
    database = openReadOnlyDb(DatabaseSync, path, {begin:true});
    const {intervals} = readMetrics(database, null);
    return intervals;
  } catch { return null; }
  finally { database?.close(); }
}

async function collectSubagents(path, cacheDir, now, previous, knownMainIdentity, prevDiscovery, discoveryTtlMs, parentFoldedBefore) {
  try {
    const {children, discovery} = await discoverSubagents(path, cacheDir, knownMainIdentity, now, prevDiscovery, discoveryTtlMs);
    if (children === null) return {aggregate:previous ?? null, changed:false, discovery, needsParentUnfold:false};
    if (!children.length) {
      if (isEmptyAggregate(previous)) return {aggregate:previous, changed:false, discovery, needsParentUnfold:false};
      return {
        aggregate:{metrics:null, intervals:[], editFiles:[], added:0, removed:0,
          combinedClosedActiveMs:0, combinedFoldedBefore:null, children:{}},
        changed:true, discovery, needsParentUnfold:false,
      };
    }

    const childStamps = children.map(childInfo => ({
      ...childInfo,
      stamp:databaseStampSync(childInfo.path),
    }));

    const prevChildren = previous?.children ?? {};
    const legacyChildren = hasLegacyChildArrays(prevChildren);
    const sameSet = !legacyChildren && Object.keys(prevChildren).length === childStamps.length &&
      childStamps.every(item => Object.hasOwn(prevChildren, item.file) && sameStamp(prevChildren[item.file]?.stamp, item.stamp));
    if (sameSet) return {aggregate:previous, changed:false, discovery, needsParentUnfold:false};

    const currentFileSet = new Set(childStamps.map(item => item.file));
    const childRemoved = Object.keys(prevChildren).some(file => !currentFileSet.has(file));
    const hadChildren = Object.keys(prevChildren).length > 0;
    const baseCombinedFoldedBefore = hadChildren ? (previous?.combinedFoldedBefore ?? null) : parentFoldedBefore;

    const dirtyItems = childStamps.filter(item =>
      !Object.hasOwn(prevChildren, item.file) || !sameStamp(prevChildren[item.file]?.stamp, item.stamp));
    const collected = await mapConcurrent(dirtyItems, SUBAGENT_CONCURRENCY, async item => {
      const prevEntry = prevChildren[item.file];
      const isNewActivity = !Object.hasOwn(prevChildren, item.file) ||
        !(prevEntry?.hasActivity ?? (prevEntry?.activeMs !== null && Boolean(prevEntry?.intervals)));
      const value = await collectCliHudMetrics({
        databasePath:item.path, cacheDir, now,
        includeSubagents:false, _includeFacts:true, _stamp:item.stamp,
        _needIntervalsFrom:isNewActivity ? (baseCombinedFoldedBefore ?? -Infinity) : undefined,
      });
      return [item.file, {
        summary:{
          stamp:item.stamp,
          input:value.input, output:value.output, cacheRead:value.cacheRead,
          samples:value.samples, tps:value.tps, ttftMs:value.ttftMs,
          activeMs:value.activeMs,
          added:value.edits.added, removed:value.edits.removed,
          hasActivity:value.activeMs !== null && Boolean(value._facts?.intervals),
          hasEdits:Boolean(value._facts?.editFiles) && value.edits.added !== null && value.edits.removed !== null,
          openStepMinStart:value._facts?.openStepMinStart ?? null,
          hasUndatedOpenStep:Boolean(value._facts?.hasUndatedOpenStep),
        },
        intervals:value._facts?.intervals ?? null,
        editFiles:value._facts?.editFiles ?? null,
        rolledBack:Boolean(value._facts?.rolledBack),
        unfoldedAll:isNewActivity && baseCombinedFoldedBefore === null,
        isNewActivity,
      }];
    });
    const updatedMap = new Map(collected);
    const nextChildren = {};
    const totals = {count:childStamps.length, input:0, output:0, cacheRead:0, samples:0, tps:0, ttftMs:0};
    const dirtyIntervals = [], dirtyEditFiles = [];
    let metricsKnown = true, activityKnown = true, editsKnown = true, added = 0, removed = 0;
    let anyChildRolledBack = false, newChildBeforeFolded = false;

    for (const item of childStamps) {
      const updated = updatedMap.get(item.file);
      const summary = updated ? updated.summary : compactChildSummary(prevChildren[item.file]);
      nextChildren[item.file] = summary;
      if (summary.input === null || summary.output === null || summary.cacheRead === null) metricsKnown = false;
      else {
        totals.input += summary.input; totals.output += summary.output; totals.cacheRead += summary.cacheRead;
        totals.samples += summary.samples;
        totals.tps += (summary.tps ?? 0) * summary.samples;
        totals.ttftMs += (summary.ttftMs ?? 0) * summary.samples;
      }
      if (!summary.hasActivity) activityKnown = false;
      if (!summary.hasEdits) editsKnown = false;
      else { added += summary.added; removed += summary.removed; }
      if (updated) {
        if (updated.rolledBack) anyChildRolledBack = true;
        if (updated.intervals) {
          if (updated.isNewActivity && baseCombinedFoldedBefore !== null &&
              updated.intervals.some(([start]) => start < baseCombinedFoldedBefore)) {
            newChildBeforeFolded = true;
          }
          dirtyIntervals.push(...updated.intervals);
        }
        if (updated.editFiles) dirtyEditFiles.push(...updated.editFiles);
      }
    }

    const needsParentUnfold = newChildBeforeFolded ||
      ((childRemoved || anyChildRolledBack) && baseCombinedFoldedBefore !== null);
    const needsFullChildIntervals = activityKnown && (
      childRemoved || anyChildRolledBack || newChildBeforeFolded ||
      (!Array.isArray(previous?.intervals) && dirtyItems.length < childStamps.length)
    );
    const needsFullChildEdits = editsKnown && (
      childRemoved || anyChildRolledBack ||
      (!Array.isArray(previous?.editFiles) && dirtyItems.length < childStamps.length)
    );

    let nextIntervals;
    if (!activityKnown) {
      nextIntervals = previous?.intervals ?? null;
    } else if (needsFullChildIntervals) {
      const allIntervals = await mapConcurrent(childStamps, SUBAGENT_CONCURRENCY, async item => {
        const updated = updatedMap.get(item.file);
        if (updated && updated.unfoldedAll && updated.intervals) return updated.intervals;
        const value = await collectCliHudMetrics({
          databasePath:item.path, cacheDir, now,
          includeSubagents:false, _includeFacts:true, _stamp:item.stamp,
          _needIntervalsFrom:-Infinity,
        });
        return value._facts?.intervals ?? [];
      });
      nextIntervals = mergeIntervals(allIntervals.flat());
    } else {
      const prevIntervals = hadChildren && Array.isArray(previous?.intervals) ? previous.intervals : [];
      const incoming = baseCombinedFoldedBefore !== null
        ? filterIntervalsAfter(dirtyIntervals, baseCombinedFoldedBefore) : dirtyIntervals;
      nextIntervals = mergeIntervals([...prevIntervals, ...incoming]);
    }

    let nextEditFiles;
    if (!editsKnown) {
      nextEditFiles = previous?.editFiles ?? null;
    } else if (needsFullChildEdits) {
      const allEditLists = await mapConcurrent(childStamps, SUBAGENT_CONCURRENCY, async item => {
        const updated = updatedMap.get(item.file);
        if (updated?.editFiles) return updated.editFiles;
        const prevEntry = prevChildren[item.file];
        if (Array.isArray(prevEntry?.editFiles)) return prevEntry.editFiles;
        return (await readCachedEditFiles(item, cacheDir, now)) ?? [];
      });
      const editSet = new Set();
      for (const list of allEditLists) for (const editPath of list) editSet.add(editPath);
      nextEditFiles = [...editSet];
    } else {
      const editSet = new Set(hadChildren && Array.isArray(previous?.editFiles) ? previous.editFiles : []);
      for (const editPath of dirtyEditFiles) editSet.add(editPath);
      nextEditFiles = [...editSet];
    }

    const metrics = metricsKnown ? {...totals, cacheHitRate:totals.input > 0 ? totals.cacheRead / totals.input : null,
      tps:totals.samples ? totals.tps / totals.samples : null,
      ttftMs:totals.samples ? totals.ttftMs / totals.samples : null} : previous?.metrics ?? {
        ...totals, input:null, output:null, cacheRead:null, cacheHitRate:null, tps:null, ttftMs:null};
    const nextAggregate = {
      metrics,
      intervals:nextIntervals,
      editFiles:nextEditFiles,
      added:editsKnown ? added : previous?.added ?? null,
      removed:editsKnown ? removed : previous?.removed ?? null,
      combinedClosedActiveMs:needsParentUnfold ? 0 : (hadChildren ? previous?.combinedClosedActiveMs : undefined),
      combinedFoldedBefore:needsParentUnfold ? null : (hadChildren ? previous?.combinedFoldedBefore : undefined),
      children:nextChildren,
    };
    return {aggregate:nextAggregate, changed:true, discovery, needsParentUnfold};
  } catch { return {aggregate:previous ?? null, changed:false, discovery:prevDiscovery ?? null, needsParentUnfold:false}; }
}

/** Read aggregate metrics without changing the conversation database. */
export async function collectCliHudMetrics({databasePath, now = Date.now(), cacheDir, isActive = false, runId,
  includeSubagents = true, _includeFacts = false, _stamp = undefined, _needIntervalsFrom = undefined} = {}) {
  if (!databasePath) return empty();
  const path = resolve(databasePath);
  const cachePath = cacheDir && join(cacheDir, basename(path) + '.metrics.json');
  const stamp = _stamp !== undefined ? _stamp : databaseStampSync(path);

  let cache;
  let cacheFileState = null;
  let cacheFromMemory = false;
  if (cachePath) {
    cacheFileState = cacheFileStateSync(cachePath);
    const memEntry = metricsMemoryCache.get(cachePath);
    if (cacheFileState && memEntry && sameCacheFileState(memEntry.fileState, cacheFileState) &&
        memEntry.entry?.stamp?.path === path) {
      cache = memEntry.entry;
      cacheFromMemory = true;
    } else if (!cacheFileState && memEntry) {
      metricsMemoryCache.delete(cachePath);
    }
  }

  if (cachePath && !cacheFromMemory && cacheFileState) {
    const cacheText = await readFile(cachePath, 'utf8').catch(() => null);
    if (cacheText) {
      try {
        const value = JSON.parse(cacheText);
        if (value.snapshot && value.stamp?.path === path &&
            (value.version === 5 || value.version === 6 || value.version === CACHE_VERSION)) {
          cache = value;
          if (cache.version === 5 || typeof cache.snapshot?.context?.isEstimate !== 'boolean') {
            // Preserve observed activity, which cannot be rebuilt from SQLite.
            // Retry the scalar read on the next refresh even if this one fails.
            cache.snapshot.context = empty().context;
            cache.stamp = {path};
            cache.cursor = null;
          } else if (cache.version === 6) {
            // Upgrade v6 cache cleanly to incremental v7 on next read while keeping observed.
            cache.cursor = null;
          } else {
            setBounded(metricsMemoryCache, cachePath, {fileState:cacheFileState, entry:cache});
          }
        }
      } catch { /* No reusable cache yet. */ }
    }
  }

  const discoveryKey = `${cacheDir ?? ''}::${path}`;
  const memDiscovery = discoveryMemoryCache.get(discoveryKey) ?? null;
  const diskDiscovery = cache?.discovery ?? null;
  const prevDiscovery = memDiscovery && diskDiscovery
    ? ((memDiscovery.scannedAt ?? -Infinity) >= (diskDiscovery.scannedAt ?? -Infinity) ? memDiscovery : diskDiscovery)
    : (memDiscovery ?? diskDiscovery);

  let effectiveStamp = stamp;
  let snapshot = cloneSnapshot(cache?.snapshot), intervals = cache?.intervals, editFiles = cache?.editFiles,
    waiting = cache?.waiting ?? false, cursor = cache?.cursor ?? null;
  let closedActiveMs = cache?.closedActiveMs ?? 0;
  let foldedBefore = cache?.foldedBefore ?? null;
  let dbUpdated = false, rolledBack = false, knownMainIdentity = null;

  const stampChanged = Boolean(stamp && (!cache || !sameStamp(cache.stamp, stamp) || !cursor));
  const needUnfoldFromDb = Boolean(stamp && _needIntervalsFrom !== undefined &&
    foldedBefore !== null && foldedBefore > _needIntervalsFrom);

  if (stampChanged || needUnfoldFromDb) {
    let database;
    try {
      const DatabaseSync = await getDatabaseSync();
      database = openReadOnlyDb(DatabaseSync, path, {begin:true});
      const useIncremental = !needUnfoldFromDb && cache?.version === CACHE_VERSION;
      const alreadyConfirmed = Boolean(prevDiscovery?.mainConfirmed && prevDiscovery.folder === dirname(path));
      const needIdentityNow = includeSubagents && stampChanged && !alreadyConfirmed;
      let needsCheckpointEstimate = false, checkpointRow = null, cascadeId = undefined;
      ({snapshot, intervals, waiting, editFiles, cursor, rolledBack,
        needsCheckpointEstimate, checkpointRow, cascadeId} = readMetrics(database, useIncremental ? cache : null, needIdentityNow));
      if (needsCheckpointEstimate && cursor?.checkpoint) {
        const {checkpointContextTokens} = await import('./cli-hud-checkpoint.mjs');
        checkpointRow ??= database.prepare('SELECT idx, metadata, step_payload FROM steps WHERE idx = ?').get(cursor.checkpoint.idx);
        const previousChat = findPreviousChatForCheckpoint(database, cursor.checkpoint);
        cursor.checkpoint.estimatedUsed = checkpointContextTokens(database,
          {...checkpointRow, checkpointIndex:cursor.checkpoint.checkpointIndex}, previousChat);
        snapshot.context.used = cursor.checkpoint.estimatedUsed;
      }
      if (needUnfoldFromDb) {
        closedActiveMs = 0;
        foldedBefore = null;
      } else if (rolledBack && foldedBefore !== null) {
        intervals = filterIntervalsAfter(intervals, foldedBefore);
      }
      if (includeSubagents && stampChanged && (!alreadyConfirmed || rolledBack)) {
        knownMainIdentity = readIdentityFromDatabase(database, path, rolledBack ? undefined : cascadeId);
      }
      if (stampChanged) dbUpdated = true;
    } catch { effectiveStamp = cache?.stamp ?? null; }
    finally { database?.close(); }
  }
  if (!snapshot) return empty();

  let observed = cache?.observed ?? [];
  let observedChanged = false;
  const previous = cache?.activity, elapsed = now - (previous?.at ?? now);
  // Status commands run about every 300 ms. Observe only short, continuous
  // intervals in this CLI run; a stale running DB row never counts downtime.
  if (runId && previous?.runId === runId && previous.isActive && elapsed > 0 && elapsed <= 10000) {
    observed = mergeIntervals([...observed, [previous.at, now]]);
    observedChanged = true;
  }
  snapshot.isActive = isActive && !waiting;
  let directIntervals = observed.length
    ? mergeIntervals([...(intervals ?? []), ...observed])
    : (intervals ?? []);
  const unfoldedDirectIntervals = directIntervals;
  if (snapshot.activeMs !== null) snapshot.activeMs = closedActiveMs + sumIntervals(directIntervals);

  const parentOpenStepMinStart = cursor?.openStepMinStart ?? null;
  const parentHasUndatedOpenStep = Boolean(cursor?.hasUndatedOpenStep) ||
    Boolean(cursor?.openSteps?.length && cursor.openStepMinStart === undefined);

  const discoveryTtlMs = snapshot.isActive && previous?.isActive && previous?.runId === runId &&
    elapsed >= ACTIVE_WRITE_THROTTLE_MS ? ACTIVE_WRITE_THROTTLE_MS : DISCOVERY_TTL_MS;

  const effectivePrevDiscovery = rolledBack && prevDiscovery
    ? {...prevDiscovery, mainConfirmed:false}
    : prevDiscovery;
  const mainProbe = dbUpdated && knownMainIdentity !== null
    ? {stamp:effectiveStamp, result:knownMainIdentity}
    : null;
  const subagentResult = includeSubagents
    ? await collectSubagents(path, cacheDir, now, cache?.aggregate, mainProbe, effectivePrevDiscovery, discoveryTtlMs, foldedBefore)
    : {aggregate:cache?.aggregate, changed:false, discovery:diskDiscovery, needsParentUnfold:false};
  let aggregate = subagentResult.aggregate;
  const discovery = subagentResult.discovery ?? diskDiscovery;
  if (includeSubagents && discovery) setBounded(discoveryMemoryCache, discoveryKey, discovery);

  if (subagentResult.needsParentUnfold && foldedBefore !== null && effectiveStamp) {
    const fullParentDbIntervals = await readFullDbIntervals(path);
    if (fullParentDbIntervals) {
      intervals = fullParentDbIntervals;
      closedActiveMs = 0;
      foldedBefore = null;
      directIntervals = observed.length ? mergeIntervals([...intervals, ...observed]) : intervals;
      if (snapshot.activeMs !== null) snapshot.activeMs = sumIntervals(directIntervals);
    }
  }

  let combinedActiveMs = null;
  const childEntries = aggregate?.children ? Object.values(aggregate.children) : [];
  const hasChildren = childEntries.length > 0;

  if (includeSubagents && hasChildren && Array.isArray(aggregate?.intervals) && snapshot.activeMs !== null) {
    let combinedClosedActiveMs = aggregate.combinedClosedActiveMs ?? closedActiveMs;
    let combinedFoldedBefore = aggregate.combinedFoldedBefore !== undefined ? aggregate.combinedFoldedBefore : foldedBefore;
    const combinedIntervals = directIntervals.length && aggregate.intervals.length
      ? mergeIntervals([...directIntervals, ...aggregate.intervals])
      : (directIntervals.length ? directIntervals : aggregate.intervals);
    combinedActiveMs = combinedClosedActiveMs + sumIntervals(combinedIntervals);

    const anyUndatedOpen = parentHasUndatedOpenStep || childEntries.some(entry => entry.hasUndatedOpenStep);
    if (!anyUndatedOpen && Number.isFinite(now)) {
      let minOpen = parentOpenStepMinStart;
      for (const entry of childEntries) {
        if (entry.openStepMinStart !== null && entry.openStepMinStart !== undefined) {
          minOpen = minOpen === null ? entry.openStepMinStart : Math.min(minOpen, entry.openStepMinStart);
        }
      }
      const windowCutoff = now - FOLD_WINDOW_MS;
      const foldCutoff = minOpen !== null ? Math.min(minOpen, windowCutoff) : windowCutoff;
      const combinedFold = foldMergedIntervals(combinedIntervals, foldCutoff);
      if (combinedFold.watermark !== null) {
        const W = combinedFold.watermark;
        combinedClosedActiveMs += combinedFold.foldedMs;
        combinedFoldedBefore = combinedFoldedBefore !== null ? Math.max(combinedFoldedBefore, W) : W;
        const directFold = foldMergedIntervals(directIntervals, W);
        closedActiveMs += directFold.foldedMs;
        foldedBefore = foldedBefore !== null ? Math.max(foldedBefore, W) : W;
        intervals = pruneIntervalsUpTo(intervals ?? [], W);
        observed = pruneIntervalsUpTo(observed, W);
        aggregate = {
          ...aggregate,
          intervals:pruneIntervalsUpTo(aggregate.intervals, W),
          combinedClosedActiveMs,
          combinedFoldedBefore,
        };
      } else if (aggregate.combinedClosedActiveMs !== combinedClosedActiveMs ||
          aggregate.combinedFoldedBefore !== combinedFoldedBefore) {
        aggregate = {...aggregate, combinedClosedActiveMs, combinedFoldedBefore};
      }
    }
  } else if (snapshot.activeMs !== null && !parentHasUndatedOpenStep && Number.isFinite(now) &&
      !(includeSubagents && hasChildren && !Array.isArray(aggregate?.intervals))) {
    const windowCutoff = now - FOLD_WINDOW_MS;
    const foldCutoff = parentOpenStepMinStart !== null ? Math.min(parentOpenStepMinStart, windowCutoff) : windowCutoff;
    const directFold = foldMergedIntervals(directIntervals, foldCutoff);
    if (directFold.watermark !== null) {
      const W = directFold.watermark;
      closedActiveMs += directFold.foldedMs;
      foldedBefore = foldedBefore !== null ? Math.max(foldedBefore, W) : W;
      intervals = pruneIntervalsUpTo(intervals ?? [], W);
      observed = pruneIntervalsUpTo(observed, W);
    }
  }

  const stateTransition = Boolean(previous?.isActive) !== Boolean(snapshot.isActive) ||
    (Boolean(snapshot.isActive) && previous?.runId !== runId);
  const activeWriteDue = Boolean(snapshot.isActive) && (elapsed < 0 || elapsed >= ACTIVE_WRITE_THROTTLE_MS);
  const shouldWrite = Boolean(cachePath) && (
    !cache || cache.version !== CACHE_VERSION || dbUpdated ||
    subagentResult.changed || stateTransition || activeWriteDue ||
    (!snapshot.isActive && observedChanged)
  );

  let lastCleanupAt = cache?.lastCleanupAt ?? null;
  const memLastCleanup = cacheDir ? (cacheDirLastCleanup.get(cacheDir) ?? null) : null;
  const effectiveLastCleanup = lastCleanupAt !== null && memLastCleanup !== null
    ? Math.max(lastCleanupAt, memLastCleanup) : (lastCleanupAt ?? memLastCleanup);
  const shouldCleanup = Boolean(cacheDir) && !_includeFacts && shouldWrite &&
    (effectiveLastCleanup === null || now - effectiveLastCleanup >= CLEANUP_INTERVAL_MS || now < effectiveLastCleanup);
  if (shouldCleanup) {
    lastCleanupAt = now;
    setBounded(cacheDirLastCleanup, cacheDir, now);
  }

  if (shouldWrite) {
    const persisted = {
      version:CACHE_VERSION,
      stamp:effectiveStamp ?? cache.stamp,
      cursor, snapshot:cloneSnapshot(snapshot),
      closedActiveMs, foldedBefore,
      intervals, editFiles, aggregate, waiting, observed,
      discovery, lastCleanupAt,
      activity:{runId, isActive:snapshot.isActive, at:now},
    };
    try {
      const writtenState = await writeJsonAtomic(cachePath, persisted);
      if (writtenState) setBounded(metricsMemoryCache, cachePath, {fileState:writtenState, entry:persisted});
    } catch { /* Metrics remain usable when the optional cache cannot be saved. */ }
  }
  if (shouldCleanup) await cleanupCacheDir(cacheDir, now);

  // Persist direct facts separately. Combining an already aggregated snapshot
  // with the same descendants on the next refresh would count their work twice.
  const result = {...snapshot, edits:{...snapshot.edits}, subagentMetrics:includeSubagents ? aggregate?.metrics ?? null : null};
  if (combinedActiveMs !== null) result.activeMs = combinedActiveMs;
  if (includeSubagents && aggregate?.editFiles && editFiles && result.edits.added !== null && result.edits.removed !== null) {
    result.edits = {files:new Set([...editFiles, ...aggregate.editFiles]).size,
      added:result.edits.added + aggregate.added, removed:result.edits.removed + aggregate.removed};
  }
  if (_includeFacts) {
    result._facts = {
      intervals:unfoldedDirectIntervals,
      editFiles,
      rolledBack,
      openStepMinStart:parentOpenStepMinStart,
      hasUndatedOpenStep:parentHasUndatedOpenStep,
    };
  }
  return result;
}
