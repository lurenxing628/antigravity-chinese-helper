import { scanFields } from './cli-hud-proto.mjs';

function firstByteLength(bytes, start, end, tag) {
  let len = 0, found = false;
  scanFields(bytes, start, end, (number, wire, valStart, valEnd) => {
    if (!found && number === tag && wire === 2) {
      len = valEnd - valStart;
      found = true;
    }
  });
  return len;
}

function repeatedByteLengths(list) {
  if (!list) return 0;
  let total = 0;
  for (let i = 0; i < list.length; i++) total += list[i].byteLength;
  return total;
}

// compaction.CarriedTokens in agy 1.5.18 counts these checkpoint strings in
// bytes. It rounds only after adding all requests and snapshots together.
export function carriedTokens(checkpoint) {
  let bytes = 0;
  const captured = checkpoint.get(30); // CapturedUserRequests supersedes UserRequests.
  if (captured?.length) {
    for (let i = 0; i < captured.length; i++) {
      const request = captured[i];
      bytes += firstByteLength(request, 0, request.length, 1);
    }
  } else {
    bytes += repeatedByteLengths(checkpoint.get(19));
  }

  const artifacts = checkpoint.get(14);
  if (artifacts) {
    for (let i = 0; i < artifacts.length; i++) {
      const artifact = artifacts[i];
      let got1 = false, got3 = false;
      scanFields(artifact, 0, artifact.length, (number, wire, valStart, valEnd) => {
        if (wire !== 2) return;
        if (number === 1 && !got1) { bytes += valEnd - valStart; got1 = true; }
        else if (number === 3 && !got3) { bytes += valEnd - valStart; got3 = true; }
      });
    }
  }

  const snapshots = checkpoint.get(20);
  if (snapshots) {
    for (let i = 0; i < snapshots.length; i++) {
      const snapshot = snapshots[i];
      let gotSpec = false, gotResult = false;
      scanFields(snapshot, 0, snapshot.length, (number, wire, valStart, valEnd) => {
        if (wire !== 2) return;
        if (number === 4 && !gotSpec) {
          gotSpec = true;
          let got1 = false, got2 = false;
          scanFields(snapshot, valStart, valEnd, (n, w, s, e) => {
            if (w !== 2) return;
            if (n === 1 && !got1) { bytes += e - s; got1 = true; }
            else if (n === 2 && !got2) { bytes += e - s; got2 = true; }
          });
        } else if (number === 5 && !gotResult) {
          gotResult = true;
          let got1 = false, got2 = false;
          scanFields(snapshot, valStart, valEnd, (n, w, s, e) => {
            if (w !== 2) return;
            if (n === 1 && !got1) { bytes += e - s; got1 = true; }
            else if (n === 2 && !got2) { bytes += e - s; got2 = true; }
            else if (n === 3) { bytes += e - s; }
          });
        }
      });
    }
  }

  const tasks = checkpoint.get(21);
  if (tasks) {
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      let mask = 0;
      scanFields(task, 0, task.length, (number, wire, valStart, valEnd) => {
        if (wire !== 2) return;
        if ((number === 1 || number === 2 || number === 3 || number === 4 || number === 7) && !(mask & (1 << number))) {
          mask |= 1 << number;
          bytes += valEnd - valStart;
        }
      });
    }
  }

  return Math.floor(bytes / 4);
}
