import { bytesEqualAscii, decodeCounter, fields, first, scanFields, utf8Slice } from './cli-hud-proto.mjs';
import { carriedTokens } from './cli-hud-carried.mjs';

const toolSteps = new Set([5,7,8,9,21,25,28,31,33,38,65,73,84,85,86,91,100,127,132]);
const CHECKPOINT_FIELDS = new Set([4, 5, 6, 14, 16, 17, 19, 20, 21, 30]);

function hasNonWhitespace(bytes, start, end) {
  for (let i = start; i < end; i++) {
    const b = bytes[i];
    if (b >= 0x80) return utf8Slice(bytes, start, end).trim().length > 0;
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0b && b !== 0x0c) return true;
  }
  return false;
}

function compactCommandNameMatch(bytes, start, end) {
  let matched = false, got27 = false;
  scanFields(bytes, start, end, (n2, w2, s2, e2) => {
    if (got27 || n2 !== 27 || w2 !== 2) return;
    got27 = true;
    let got1 = false;
    scanFields(bytes, s2, e2, (n3, w3, s3, e3) => {
      if (got1 || n3 !== 1 || w3 !== 2) return;
      got1 = true;
      let gotName = false;
      scanFields(bytes, s3, e3, (n4, w4, s4, e4) => {
        if (gotName || n4 !== 1 || w4 !== 2) return;
        gotName = true;
        matched = bytesEqualAscii(bytes, s4, e4, 'compact');
      });
    });
  });
  return matched;
}

function compactInput(payload) {
  if (!(payload instanceof Uint8Array)) return false;
  let result = false, decided = false, got19 = false;
  scanFields(payload, 0, payload.length, (number, wire, s19, e19) => {
    if (got19 || number !== 19 || wire !== 2) return;
    got19 = true;
    scanFields(payload, s19, e19, (nItem, wItem, sItem, eItem) => {
      if (decided || nItem !== 3 || wItem !== 2) return;
      let has2 = false, tag2Start = -1, tag2End = -1, tag1Start = -1, tag1End = -1;
      scanFields(payload, sItem, eItem, (n, w, s, e) => {
        if (n === 2) {
          if (!has2) {
            has2 = true;
            if (w === 2) { tag2Start = s; tag2End = e; }
          }
        } else if (n === 1 && w === 2 && tag1Start < 0) {
          tag1Start = s; tag1End = e;
        }
      });
      if (has2) {
        decided = true;
        result = tag2Start >= 0 && compactCommandNameMatch(payload, tag2Start, tag2End);
      } else if (tag1Start >= 0 && hasNonWhitespace(payload, tag1Start, tag1End)) {
        decided = true;
        result = false;
      }
    });
  });
  return result;
}

function isAskQuestionMetadata(metadata) {
  if (!(metadata instanceof Uint8Array)) return false;
  let got4 = false, got29 = false, matched = false;
  scanFields(metadata, 0, metadata.length, (number, wire, s, e) => {
    if (matched || wire !== 2) return;
    if (number === 4 && !got4) {
      got4 = true;
      let gotName = false;
      scanFields(metadata, s, e, (n, w, ns, ne) => {
        if (!gotName && n === 2 && w === 2) {
          gotName = true;
          if (bytesEqualAscii(metadata, ns, ne, 'ask_question')) matched = true;
        }
      });
    } else if (number === 29 && !got29) {
      got29 = true;
      let gotName = false;
      scanFields(metadata, s, e, (n, w, ns, ne) => {
        if (!gotName && n === 2 && w === 2) {
          gotName = true;
          if (bytesEqualAscii(metadata, ns, ne, 'ask_question')) matched = true;
        }
      });
    }
  });
  return matched;
}

// The native transcript labels the completed checkpoint as manual only when
// the closest preceding substantive step is a structured /compact user input.
function manualCheckpoint(database,idx) {
  const rows = database.prepare('SELECT idx, step_type FROM steps WHERE idx < ? ORDER BY idx DESC');
  let readMeta = null;
  for (const row of rows.iterate(idx)) {
    if (row.step_type === 15 || row.step_type === 23) return false;
    if (row.step_type === 14) {
      const user = database.prepare('SELECT step_payload FROM steps WHERE idx = ?').get(row.idx);
      return compactInput(user?.step_payload);
    }
    if (toolSteps.has(row.step_type)) {
      readMeta ??= database.prepare('SELECT metadata FROM steps WHERE idx = ?');
      const step = readMeta.get(row.idx);
      if (!isAskQuestionMetadata(step?.metadata)) return false;
    }
  }
  return false;
}

function parseSummaryUsage(bytes, start, end) {
  let inTokens = 0, outTokens = 0, cached = 0, thinking = 0, response = 0;
  let got2 = false, got3 = false, got5 = false, got9 = false, got10 = false;
  scanFields(bytes, start, end, (number, wire, s, e) => {
    if (wire !== 0) return;
    if (number === 2 && !got2) { inTokens = decodeCounter(bytes, s, e); got2 = true; }
    else if (number === 3 && !got3) { outTokens = decodeCounter(bytes, s, e); got3 = true; }
    else if (number === 5 && !got5) { cached = decodeCounter(bytes, s, e); got5 = true; }
    else if (number === 9 && !got9) { thinking = decodeCounter(bytes, s, e); got9 = true; }
    else if (number === 10 && !got10) { response = decodeCounter(bytes, s, e); got10 = true; }
  });
  return { input: inTokens + cached, summary: response || Math.max(0, outTokens - thinking) };
}

// Native compaction.RequestTokens uses the last retry that reported usage.
function summaryRequest(metadataBytes) {
  if (!(metadataBytes instanceof Uint8Array)) return {input:0,summary:0};
  let lastUsageStart = -1, lastUsageEnd = -1;
  scanFields(metadataBytes, 0, metadataBytes.length, (number, wire, s, e) => {
    if (number !== 28 || wire !== 2) return;
    let found = false;
    scanFields(metadataBytes, s, e, (rn, rw, rs, re) => {
      if (!found && rn === 2 && rw === 2) {
        found = true;
        lastUsageStart = rs;
        lastUsageEnd = re;
      }
    });
  });
  return lastUsageStart >= 0 ? parseSummaryUsage(metadataBytes, lastUsageStart, lastUsageEnd) : {input:0,summary:0};
}

// CLI ContextModel.collectStats keeps the displayed system/tool categories
// when a checkpoint replaces the conversation. The separate transcript marker
// uses ContextOverheadTokens and counts every non-conversation group.
function retainedOverheads(chat) {
  let reported = 0;
  let system, tools, other = 0, conversation = 0, markerHistory = 0, markerOther = 0;
  if (chat) {
    const usageBytes = first(chat, 4);
    if (usageBytes instanceof Uint8Array) {
      let inTokens = 0, cached = 0, got2 = false, got5 = false;
      scanFields(usageBytes, 0, usageBytes.length, (n, w, s, e) => {
        if (w !== 0) return;
        if (n === 2 && !got2) { inTokens = decodeCounter(usageBytes, s, e); got2 = true; }
        else if (n === 5 && !got5) { cached = decodeCounter(usageBytes, s, e); got5 = true; }
      });
      reported = inTokens + cached;
    }
    const startBytes = first(chat, 9);
    if (startBytes instanceof Uint8Array) {
      let got10 = false;
      scanFields(startBytes, 0, startBytes.length, (n10, w10, s10, e10) => {
        if (got10 || n10 !== 10 || w10 !== 2) return;
        got10 = true;
        let got3 = false;
        scanFields(startBytes, s10, e10, (n3, w3, s3, e3) => {
          if (got3 || n3 !== 3 || w3 !== 2) return;
          got3 = true;
          scanFields(startBytes, s3, e3, (n1, w1, sg, eg) => {
            if (n1 !== 1 || w1 !== 2) return;
            let type = 0, count = 0, gotType = false, gotCount = false, listed = 0;
            scanFields(startBytes, sg, eg, (gn, gw, gs, ge) => {
              if (gw === 0) {
                if (gn === 2 && !gotType) { type = decodeCounter(startBytes, gs, ge); gotType = true; }
                else if (gn === 4 && !gotCount) { count = decodeCounter(startBytes, gs, ge); gotCount = true; }
              } else if (gw === 2 && gn === 5) {
                let isListed = false, entryCount = 0, gotLabel = false, gotEntryCount = false;
                scanFields(startBytes, gs, ge, (en, ew, es, ee) => {
                  if (en === 1 && ew === 2 && !gotLabel) {
                    gotLabel = true;
                    isListed = bytesEqualAscii(startBytes, es, ee, 'flows') ||
                      bytesEqualAscii(startBytes, es, ee, 'skills') ||
                      bytesEqualAscii(startBytes, es, ee, 'subagents');
                  } else if (en === 3 && ew === 0 && !gotEntryCount) {
                    entryCount = decodeCounter(startBytes, es, ee);
                    gotEntryCount = true;
                  }
                });
                if (isListed) listed += entryCount;
              }
            });
            if (type === 7) {
              conversation = count;
              markerHistory += count;
              return;
            }
            markerOther += count;
            if (type === 1) {
              // The panel lists flows, skills and subagents separately, and replaces
              // its main system entry if another system group is supplied.
              system = count - listed;
              other += listed;
            } else if (type === 2) {
              tools = count;
            } else if (type >= 3 && type <= 10) {
              other += count;
            }
          });
        });
      });
    }
  }
  const inferred = history => history > 0 && reported > history ? reported - history : 0;
  return {
    marker:markerOther || inferred(markerHistory),
    panel:(system ?? 0) + (tools ?? 0) + other +
      (system === undefined && tools === undefined ? inferred(conversation) : 0),
  };
}

export function checkpointContextTokens(database,step,previousChat) {
  let checkpointBytes = null;
  if (step.step_payload instanceof Uint8Array) {
    scanFields(step.step_payload, 0, step.step_payload.length, (number, wire, s, e) => {
      if (checkpointBytes === null && number === 30 && wire === 2) {
        checkpointBytes = step.step_payload.subarray(s, e);
      }
    });
  }
  const checkpoint = fields(checkpointBytes, CHECKPOINT_FIELDS);
  const request = summaryRequest(step.metadata);
  const carried = carriedTokens(checkpoint);
  const textBytes = (first(checkpoint, 4)?.byteLength ?? 0) +
    (first(checkpoint, 5)?.byteLength ?? 0) +
    (first(checkpoint, 6)?.byteLength ?? 0);
  const summary = !first(checkpoint,16) && !first(checkpoint,17) && request.summary
    ? request.summary : Math.floor(textBytes / 4);
  const overhead = retainedOverheads(previousChat);
  const panel = overhead.panel + summary + carried;
  if (request.input && request.summary && overhead.marker) {
    const marker = overhead.marker + request.summary + carried;
    if (marker !== panel && manualCheckpoint(database,step.idx)) return marker;
  }
  return panel;
}
