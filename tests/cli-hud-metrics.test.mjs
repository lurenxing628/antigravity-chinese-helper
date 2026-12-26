import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectCliHudMetrics } from '../runtime/cli-hud-metrics.mjs';
import { bytesEqualAscii, counter, fields, first, readTimestampMs, scanFields, utf8Slice } from '../runtime/cli-hud-proto.mjs';
import { carriedTokens } from '../runtime/cli-hud-carried.mjs';

const integer = n => {
  let rest = BigInt(n); const bytes = [];
  do { const byte = Number(rest & 127n); rest >>= 7n; bytes.push(byte | (rest ? 128 : 0)); } while (rest);
  return Buffer.from(bytes);
};
const scalar = (n, value) => Buffer.concat([integer(n * 8), integer(value)]);
const bytes = (n, value) => {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([integer(n * 8 + 2), integer(body.length), body]);
};
const message = (...parts) => Buffer.concat(parts);
const duration = seconds => scalar(1, seconds);
const timestamp = seconds => scalar(1, seconds);
const usage = (input, output, cache = 0) => message(scalar(2, input), scalar(3, output), scalar(5, cache));
async function fixture(run) {
  const folder = await mkdtemp(join(tmpdir(), 'agy-hud-metrics-'));
  const path = join(folder, 'conversation.db'), database = new DatabaseSync(path);
  database.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
  try { await run({database, path, cacheDir:join(folder, 'cache')}); }
  finally { database.close(); await rm(folder, {recursive:true, force:true}); }
}

test('matches Desktop retry selection, cumulative cache input and last-ten arithmetic TPS', async () => {
  await fixture(async ({database, path}) => {
    const insert = database.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    for (let i = 1; i <= 12; i++) {
      const chat = message(bytes(4, i === 12 ? usage(999, 999, 999) : usage(100, i * 10, 20)),
        ...(i === 12 ? [bytes(17, bytes(2, message(usage(80, 120, 40), scalar(4, 16)))), bytes(17, bytes(3, 'retry without usage'))] : []),
        bytes(11, duration(1)), bytes(12, duration(1)),
        bytes(9, message(bytes(10, message(scalar(1, 2400), scalar(4, 256000))), scalar(2, 18446744073709551615n))));
      insert.run(i, bytes(1, chat));
    }
    const value = await collectCliHudMetrics({databasePath:path});
    assert.equal(value.input, 1440);
    assert.equal(value.output, 780);
    assert.equal(value.cacheRead, 260);
    assert.equal(value.cacheHitRate, 260 / 1440);
    assert.equal(value.tps, 37.5);
    assert.equal(value.ttftMs, 1000);
    assert.equal(value.samples, 10);
    assert.deepEqual(value.context, {used:136, window:null, compactAt:256000, isEstimate:false});
  });
});

test('only a completed compaction replaces measured input until a newer request reports usage', async () => {
  await fixture(async ({database, path}) => {
    const put = database.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    const step = database.prepare('INSERT INTO steps VALUES (?, 23, ?, NULL, ?)');
    const chat = (index, measured) => message(bytes(2, integer(index)), bytes(1, message(
      bytes(9, bytes(10, message(scalar(1, 539412), scalar(4, 512000)))),
      ...(measured ? [bytes(4, measured)] : []))));
    const read = async () => (await collectCliHudMetrics({databasePath:path})).context;
    put.run(1, chat(410, usage(1200, 80, 508000)));
    put.run(2, chat(414)); // A request without billing data cannot displace the last measurement.
    step.run(420, 2, bytes(30, message(scalar(1, 2), bytes(5, 'x'.repeat(64)))));
    step.run(430, 3, bytes(30, message(scalar(1, 3), scalar(9, 1)))); // Intent-only.
    assert.equal((await read()).used, 509200);
    database.exec('UPDATE steps SET status = 3 WHERE idx = 420');
    put.run(3, chat(440)); // Already after completion, usage still pending.
    const compacted = await read();
    assert.equal(compacted.isEstimate, true);
    assert.equal(compacted.used, 16); // Native fallback for the 64-byte summary.
    assert.equal(compacted.compactAt, 512000);
    put.run(4, chat(450, usage(4000, 80, 19000)));
    assert.deepEqual(await read(), {used:23000, window:null, compactAt:512000, isEstimate:false});
  });
});

test('a v5 cache keeps observed activity while retrying the new context reading', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    database.exec('INSERT INTO steps (idx,step_type,status) VALUES (0,15,3)');
    const opts = {databasePath:path,cacheDir,includeSubagents:false};
    await collectCliHudMetrics(opts);
    const cachePath = join(cacheDir, 'conversation.db.metrics.json');
    const old = JSON.parse(await readFile(cachePath,'utf8'));
    old.version = 5;
    old.snapshot.context = {used:539412, compactAt:512000, window:null};
    old.observed = [[2000,7000]];
    database.exec('ALTER TABLE gen_metadata RENAME TO temporarily_unavailable');
    await writeFile(cachePath,JSON.stringify(old));
    const waiting = await collectCliHudMetrics(opts);
    assert.equal(waiting.context.used,null);
    assert.equal(waiting.activeMs,5000);
    database.exec('ALTER TABLE temporarily_unavailable RENAME TO gen_metadata');
    database.prepare('INSERT INTO gen_metadata VALUES (0,?)').run(bytes(1,bytes(4,usage(2000,42,8000))));
    const updated = await collectCliHudMetrics(opts);
    assert.equal(updated.context.used,10000);
    assert.equal(updated.context.isEstimate,false);
    assert.equal(updated.activeMs,5000);
  });
});

test('a manual /compact uses the transcript estimate when the checkpoint carries fallback summary text', async () => {
  await fixture(async ({database,path}) => {
    const group = message(scalar(2,7),scalar(4,500));
    const before = message(scalar(1,1100),bytes(3,bytes(1,group)));
    const chat = message(bytes(4,usage(400,17,500)),bytes(9,bytes(10,before)));
    database.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(0,message(scalar(2,10),bytes(1,chat)));
    const step = database.prepare('INSERT INTO steps VALUES (?, ?, 3, ?, ?)');
    const command = bytes(2,bytes(27,bytes(1,bytes(1,'compact'))));
    step.run(11,14,null,bytes(19,bytes(3,command)));
    const summaryUsage = message(scalar(2,50),scalar(3,120),scalar(9,20));
    const checkpoint = message(scalar(17,1),bytes(5,'fallback'),bytes(19,'12345678'));
    step.run(12,23,bytes(28,bytes(2,summaryUsage)),bytes(30,checkpoint));
    const {context} = await collectCliHudMetrics({databasePath:path});
    // 900 reported input minus 500 conversation, plus 100 summary and 2 carried.
    assert.equal(context.used,502);
    assert.equal(context.isEstimate,true);
    database.prepare('UPDATE steps SET step_payload = ? WHERE idx = 11')
      .run(bytes(19,bytes(3,bytes(1,'regular message'))));
    assert.equal((await collectCliHudMetrics({databasePath:path})).context.used,404);
  });
});

test('counts confirmed FileEdit results and unions active intervals; cached running time advances', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    const step = database.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
    step.run(1, 15, 3, message(bytes(1, timestamp(100)), bytes(7, timestamp(104)), bytes(9, usage(10, 1))), null);
    const tool = name => bytes(4, bytes(2, name));
    const edit = (path, added, removed) => bytes(140, bytes(2, bytes(6, message(
      bytes(1, 'type.googleapis.com/exa.cortex.core.tools.FileEdit'),
      bytes(2, message(bytes(2, path), bytes(4, message(scalar(1, added), scalar(2, removed)))))))));
    step.run(2, 132, 3, message(tool('edit_file'), bytes(32, timestamp(103)), bytes(8, timestamp(106))), edit('/a', 5, 2));
    step.run(3, 132, 3, message(tool('write_file'), bytes(32, timestamp(105)), bytes(8, timestamp(107))), edit('/a', 1, 0));
    step.run(4, 132, 7, tool('edit_file'), edit('/b', 99, 99)); // failed edit
    step.run(5, 132, 2, message(tool('run_command'), bytes(32, timestamp(110))), null);
    step.run(6, 132, 3, message(tool('schedule'), bytes(32, timestamp(200)), bytes(8, timestamp(900000))), null);
    const value = await collectCliHudMetrics({databasePath:path, now:112000, cacheDir, runId:'first', isActive:true});
    assert.deepEqual(value.edits, {files:1, added:6, removed:2});
    assert.equal(value.activeMs, 7000); // Restored completed [100,107], no stale-running estimate.
    assert.equal(value.isActive, true);
    const cached = await collectCliHudMetrics({databasePath:path, now:115000, cacheDir, runId:'first', isActive:true});
    assert.equal(cached.activeMs, 10000);
    const persisted = JSON.parse(await readFile(join(cacheDir, 'conversation.db.metrics.json'), 'utf8'));
    assert.equal(persisted.activity.at, 115000);
    const restarted = await collectCliHudMetrics({databasePath:path, now:1000000, cacheDir, runId:'second'});
    assert.equal(restarted.activeMs, 10000); // The exit/idle gap never becomes active time.
    // Changing the database invalidates the scalar cache.
    database.prepare('UPDATE steps SET status = 3, metadata = ? WHERE idx = 5').run(message(tool('run_command'), bytes(32, timestamp(110)), bytes(8, timestamp(113))));
    const refreshed = await collectCliHudMetrics({databasePath:path, now:1000001, cacheDir, runId:'second'});
    assert.equal(refreshed.activeMs, 12000); // [100,107], [110,113] union observed [112,115]
    assert.equal(refreshed.isActive, false);
    database.exec('DROP TABLE gen_metadata'); // Simulate an unavailable metric query.
    const retained = await collectCliHudMetrics({databasePath:path, now:1000002, cacheDir, runId:'second'});
    assert.deepEqual(retained.edits, refreshed.edits);
    assert.equal(retained.activeMs, refreshed.activeMs);
    database.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
    step.run(7, 132, 2, message(tool('schedule'), bytes(32, timestamp(120))), null);
    const waiting = await collectCliHudMetrics({databasePath:path, now:1000003, cacheDir, runId:'second', isActive:true});
    assert.equal(waiting.isActive, false);
    const stillWaiting = await collectCliHudMetrics({databasePath:path, now:1005003, cacheDir, runId:'second', isActive:true});
    assert.equal(stillWaiting.activeMs, waiting.activeMs);
  });
});

test('keeps main usage separate and combines each nested child last-ten sample window', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    const identityTables = db => db.exec('CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE trajectory_metadata_blob(id TEXT, data BLOB);');
    identityTables(database);
    database.prepare('INSERT INTO trajectory_meta VALUES (?)').run('main');
    database.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', Buffer.alloc(0));
    database.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, bytes(1, bytes(4, usage(1000, 100))));
    const addWork = (db, [start, end], [path, added, removed]) => {
      const step = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
      step.run(1, 15, 3, message(bytes(1, timestamp(start)), bytes(7, timestamp(end)), bytes(9, usage(10, 1))), null);
      const payload = bytes(140, bytes(2, bytes(6, message(
        bytes(1, 'type.googleapis.com/exa.cortex.core.tools.FileEdit'),
        bytes(2, message(bytes(2, path), bytes(4, message(scalar(1, added), scalar(2, removed)))))))));
      step.run(2, 132, 3, bytes(4, bytes(2, 'edit_file')), payload);
    };
    addWork(database, [100, 110], ['/same', 2, 1]);
    const makeChild = (name, parent, outputs, fork = false, interval = [105, 115], edit = ['/same', 5, 2], withWork = true) => {
      const child = new DatabaseSync(join(join(path, '..'), name + '.db'));
      try {
        child.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
        identityTables(child);
        child.prepare('INSERT INTO trajectory_meta VALUES (?)').run(name);
        child.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', message(bytes(5, parent), bytes(8, Buffer.alloc(0)), scalar(16, Number(fork))));
        for (const [index, output] of outputs.entries()) child.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(index,
          bytes(1, message(bytes(4, usage(100, output, 10)), bytes(11, duration(1)), bytes(12, duration(1)))));
        if (withWork) addWork(child, interval, edit);
      } finally { child.close(); }
    };
    makeChild('child', 'main', [20]);
    makeChild('nested', 'child', [40, 40], false, [120, 125], ['/other', 3, 1]);
    makeChild('fork', 'main', [999], true, [1000, 2000], ['/fork', 999, 999]);
    const value = await collectCliHudMetrics({databasePath:path, cacheDir});
    assert.equal(value.input, 1000);
    assert.equal(value.output, 100);
    assert.equal(value.subagentMetrics.count, 2);
    assert.equal(value.subagentMetrics.input, 330);
    assert.equal(value.subagentMetrics.output, 100);
    assert.equal(value.subagentMetrics.cacheHitRate, 30 / 330);
    assert.equal(value.subagentMetrics.tps, 50 / 3);
    assert.equal(value.subagentMetrics.samples, 3);
    assert.equal(value.activeMs, 20000); // [100,115] union [120,125], fork excluded.
    assert.deepEqual(value.edits, {files:2, added:10, removed:4});
    const cached = await collectCliHudMetrics({databasePath:path, cacheDir});
    assert.equal(cached.activeMs, value.activeMs);
    assert.deepEqual(cached.edits, value.edits);
    const direct = JSON.parse(await readFile(join(cacheDir, 'conversation.db.metrics.json'), 'utf8'));
    assert.equal(direct.snapshot.activeMs, 10000);
    assert.deepEqual(direct.snapshot.edits, {files:1, added:2, removed:1});
    makeChild('pending', 'main', [], false, undefined, undefined, false);
    const incomplete = await collectCliHudMetrics({databasePath:path, cacheDir});
    assert.equal(incomplete.activeMs, value.activeMs);
    assert.deepEqual(incomplete.edits, value.edits);
  });
});

test('missing data remains unknown; counters do not become fabricated zeroes', async () => {
  await fixture(async ({path}) => {
    const value = await collectCliHudMetrics({databasePath:path});
    assert.equal(value.input, null);
    assert.equal(value.cacheHitRate, null);
    assert.equal(value.tps, null);
    assert.equal(value.activeMs, null);
    assert.deepEqual(value.edits, {files:null, added:null, removed:null});
    const missing = await collectCliHudMetrics({databasePath:path + '.missing'});
    assert.equal(missing.input, null);
    assert.equal(missing.activeMs, null);
  });
});

test('idle refresh skips disk writes, uses one identity index, and isolates fork subagents', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    const folder = join(path, '..');
    const initDb = (db, id, metaBytes = Buffer.alloc(0)) => {
      db.exec('CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB); CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS trajectory_meta(trajectory_id TEXT, cascade_id TEXT); CREATE TABLE IF NOT EXISTS trajectory_metadata_blob(id TEXT, data BLOB);');
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(`traj-${id}`, id);
      db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', metaBytes);
    };
    initDb(database, 'main');
    database.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)')
      .run(message(bytes(1, timestamp(10)), bytes(7, timestamp(14)), bytes(9, usage(10, 2))));
    database.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(bytes(1, bytes(4, usage(200, 30, 50))));

    const createSibling = (name, metaBytes, genUsage) => {
      const siblingPath = join(folder, `${name}.db`);
      const sibling = new DatabaseSync(siblingPath);
      try {
        initDb(sibling, name, metaBytes);
        sibling.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)')
          .run(message(bytes(1, timestamp(20)), bytes(7, timestamp(25)), bytes(9, usage(10, 2))));
        if (genUsage) sibling.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(bytes(1, bytes(4, genUsage)));
      } finally { sibling.close(); }
      return siblingPath;
    };
    const childPath = createSibling('child', message(bytes(5, 'main'), bytes(8, Buffer.alloc(0)), scalar(16, 0)), usage(100, 10, 20));
    const otherPath = createSibling('other', Buffer.alloc(0), usage(50, 5, 0));
    const forkPath = createSibling('fork', message(bytes(5, 'main'), bytes(8, Buffer.alloc(0)), scalar(16, 1)), usage(999, 99, 0));
    createSibling('fork-child', message(bytes(5, 'fork'), bytes(8, Buffer.alloc(0)), scalar(16, 0)), usage(40, 8, 10));

    const first = await collectCliHudMetrics({databasePath:path, now:100000, cacheDir, runId:'r1', isActive:false});
    assert.equal(first.subagentMetrics.count, 1);
    assert.equal(first.subagentMetrics.input, 120);

    const cacheFiles = await readdir(cacheDir);
    assert.ok(cacheFiles.includes('identity-index.json'));
    assert.equal(cacheFiles.some(name => name.endsWith('.identity.json')), false);

    const mainCache = join(cacheDir, 'conversation.db.metrics.json');
    const childCache = join(cacheDir, 'child.db.metrics.json');
    const indexCache = join(cacheDir, 'identity-index.json');
    const beforeMtimes = await Promise.all([mainCache, childCache, indexCache].map(async f => (await stat(f, {bigint:true})).mtimeNs));

    // Modify an unrelated conversation DB; idle refresh must still avoid rewriting caches or identity index.
    const otherDb = new DatabaseSync(otherPath);
    try { otherDb.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(bytes(1, bytes(4, usage(60, 6, 0)))); }
    finally { otherDb.close(); }

    const idle = await collectCliHudMetrics({databasePath:path, now:100300, cacheDir, runId:'r1', isActive:false});
    assert.equal(idle.subagentMetrics.input, 120);
    const afterMtimes = await Promise.all([mainCache, childCache, indexCache].map(async f => (await stat(f, {bigint:true})).mtimeNs));
    assert.deepEqual(afterMtimes, beforeMtimes);

    // Opening the fork itself still discovers the fork's own subagent, while main excludes both.
    const forkMetrics = await collectCliHudMetrics({databasePath:forkPath, now:100600, cacheDir, runId:'r2', isActive:false});
    assert.equal(forkMetrics.subagentMetrics.count, 1);
    assert.equal(forkMetrics.subagentMetrics.input, 50);

    // Updating only one child refreshes that child without rewriting unchanged siblings.
    const childBPath = createSibling('childB', message(bytes(5, 'main'), bytes(8, Buffer.alloc(0)), scalar(16, 0)), usage(80, 12, 0));
    const twoChildren = await collectCliHudMetrics({databasePath:path, now:100900, cacheDir, runId:'r1', isActive:false});
    assert.equal(twoChildren.subagentMetrics.count, 2);
    assert.equal(twoChildren.subagentMetrics.input, 200);

    const childAMtime = (await stat(childCache, {bigint:true})).mtimeNs;
    const childBDb = new DatabaseSync(childBPath);
    try { childBDb.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(bytes(1, bytes(4, usage(20, 4, 5)))); }
    finally { childBDb.close(); }

    const partial = await collectCliHudMetrics({databasePath:path, now:101200, cacheDir, runId:'r1', isActive:false});
    assert.equal(partial.subagentMetrics.input, 225);
    assert.equal(partial.subagentMetrics.output, 26);
    assert.equal((await stat(childCache, {bigint:true})).mtimeNs, childAMtime);
    assert.ok(childPath);
  });
});

test('incremental steps, openSteps compaction, tail gen_metadata retry update, and rollback fallback', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    const tool = name => bytes(4, bytes(2, name));
    const editPayload = (filePath, added, removed) => bytes(140, bytes(2, bytes(6, message(
      bytes(1, 'type.googleapis.com/exa.cortex.core.tools.FileEdit'),
      bytes(2, message(bytes(2, filePath), bytes(4, message(scalar(1, added), scalar(2, removed)))))))));
    const putStep = database.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
    const putGen = database.prepare('INSERT INTO gen_metadata VALUES (?, ?)');

    // Initial state: gen 0 done, gen 1 in-flight (no usage yet); step 1 edit running, step 2 checkpoint running, step 3 intent-only done.
    putGen.run(0, message(bytes(2, integer(1)), bytes(1, message(
      bytes(4, usage(100, 20, 50)), bytes(11, duration(1)), bytes(12, duration(1)),
      bytes(9, bytes(10, message(scalar(4, 256000))))
    ))));
    putGen.run(1, message(bytes(2, integer(2)), bytes(1, message(
      bytes(9, bytes(10, message(scalar(4, 256000))))
    ))));
    putStep.run(1, 132, 2, message(tool('edit_file'), bytes(32, timestamp(100))), null);
    putStep.run(2, 23, 2, null, bytes(30, message(scalar(1, 1), bytes(5, 'x'.repeat(64)))));
    putStep.run(3, 23, 3, null, bytes(30, message(scalar(1, 2), scalar(9, 1))));

    const first = await collectCliHudMetrics({databasePath:path, now:100000, cacheDir, runId:'r1', isActive:true});
    assert.equal(first.input, 150);
    assert.equal(first.output, 20);
    assert.deepEqual(first.edits, {files:0, added:0, removed:0});
    assert.equal(first.context.isEstimate, false);
    assert.equal(first.context.used, 150);

    // Update gen 1 tail in place with retry usage, complete step 1 edit and out-of-order step 2 compaction behind watermark 3.
    database.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 1').run(
      message(bytes(2, integer(1)), bytes(1, message(
        bytes(4, usage(999, 999, 999)),
        bytes(17, bytes(2, usage(80, 40, 20))),
        bytes(11, duration(1)), bytes(12, duration(1)),
        bytes(9, bytes(10, message(scalar(4, 256000))))
      )))
    );
    database.prepare('UPDATE steps SET status = 3, metadata = ?, step_payload = ? WHERE idx = 1')
      .run(message(tool('edit_file'), bytes(32, timestamp(100)), bytes(8, timestamp(103))), editPayload('/a', 5, 2));
    database.exec('UPDATE steps SET status = 3 WHERE idx = 2');

    const second = await collectCliHudMetrics({databasePath:path, now:102000, cacheDir, runId:'r1', isActive:true});
    assert.equal(second.input, 250);
    assert.equal(second.output, 60);
    assert.equal(second.cacheRead, 70);
    assert.deepEqual(second.edits, {files:1, added:5, removed:2});
    assert.equal(second.context.isEstimate, true);
    assert.equal(second.context.used, 16);
    assert.equal(second.activeMs, 3000); // [100000,103000] union observed [100000,102000]

    // Append post-compaction gen 2 and edit step 4; prior edit /a and gen 1 must not be double-counted.
    putGen.run(2, message(bytes(2, integer(4)), bytes(1, message(
      bytes(4, usage(30, 10, 10)), bytes(11, duration(1)), bytes(12, duration(1)),
      bytes(9, bytes(10, message(scalar(4, 256000))))
    ))));
    putStep.run(4, 132, 3, message(tool('write_file'), bytes(32, timestamp(104)), bytes(8, timestamp(106))), editPayload('/b', 3, 1));

    const third = await collectCliHudMetrics({databasePath:path, now:104000, cacheDir, runId:'r1', isActive:false});
    assert.equal(third.input, 290);
    assert.equal(third.output, 70);
    assert.equal(third.context.isEstimate, false);
    assert.equal(third.context.used, 40);
    assert.deepEqual(third.edits, {files:2, added:8, removed:3});

    // Rollback/truncation deletes tail gen and edit step: incremental cursor falls back cleanly while keeping observed activity.
    database.exec('DELETE FROM gen_metadata WHERE idx = 2; DELETE FROM steps WHERE idx = 4;');
    const rolledBack = await collectCliHudMetrics({databasePath:path, now:200000, cacheDir, runId:'r1', isActive:false});
    assert.equal(rolledBack.input, 250);
    assert.equal(rolledBack.output, 60);
    assert.deepEqual(rolledBack.edits, {files:1, added:5, removed:2});
    assert.equal(rolledBack.context.isEstimate, true);
    assert.equal(rolledBack.context.used, 16);
    assert.equal(rolledBack.activeMs, 4000); // observed [100000,104000] preserved across rollback
  });
});

test('a v6 cache upgrades cleanly to incremental v7 while preserving observed activity', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    database.exec('INSERT INTO steps (idx,step_type,status) VALUES (0,15,3)');
    database.prepare('INSERT INTO gen_metadata VALUES (0,?)').run(bytes(1, bytes(4, usage(120, 30, 80))));
    const opts = {databasePath:path, cacheDir, includeSubagents:false};
    await collectCliHudMetrics(opts);
    const cachePath = join(cacheDir, 'conversation.db.metrics.json');
    const saved = JSON.parse(await readFile(cachePath, 'utf8'));
    saved.version = 6;
    delete saved.cursor;
    saved.observed = [[5000, 9000]];
    await writeFile(cachePath, JSON.stringify(saved));

    const upgraded = await collectCliHudMetrics(opts);
    assert.equal(upgraded.input, 200);
    assert.equal(upgraded.output, 30);
    assert.equal(upgraded.activeMs, 4000);
    const persisted = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(persisted.version, 7);
    assert.equal(persisted.cursor.stepWatermark, 0);
  });
});

test('historical interval folding keeps exact direct and subagent activeMs while shrinking cache size', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    const folder = join(path, '..');
    const identityTables = db => db.exec('CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB); CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS trajectory_meta(trajectory_id TEXT, cascade_id TEXT); CREATE TABLE IF NOT EXISTS trajectory_metadata_blob(id TEXT, data BLOB);');
    identityTables(database);
    database.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('traj-main', 'main');
    database.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', Buffer.alloc(0));

    const tool = name => bytes(4, bytes(2, name));
    const editPayload = (filePath, added, removed) => bytes(140, bytes(2, bytes(6, message(
      bytes(1, 'type.googleapis.com/exa.cortex.core.tools.FileEdit'),
      bytes(2, message(bytes(2, filePath), bytes(4, message(scalar(1, added), scalar(2, removed)))))))));
    const putStep = database.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');

    // 200 disjoint historical intervals [10s..12s], [20s..22s], ..., [2000s..2002s] = 400_000 ms
    for (let i = 1; i <= 200; i++) {
      const startSec = i * 10;
      putStep.run(i, 15, 3, message(bytes(1, timestamp(startSec)), bytes(7, timestamp(startSec + 2)), bytes(9, usage(10, 2))), null);
    }
    // Open step starting at 1950s prevents folding intervals ending > 1950s.
    putStep.run(201, 132, 2, message(tool('run_command'), bytes(32, timestamp(1950))), null);
    // Edit step in main
    putStep.run(202, 132, 3, message(tool('edit_file'), bytes(32, timestamp(2010)), bytes(8, timestamp(2012))), editPayload('/main.js', 4, 1));

    // Create subagent with 100 historical intervals overlapping odd main intervals + extra non-overlapping tail
    const childPath = join(folder, 'sub-1.db');
    const child = new DatabaseSync(childPath);
    try {
      identityTables(child);
      child.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('traj-sub-1', 'sub-1');
      child.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', message(bytes(5, 'main'), bytes(8, Buffer.alloc(0)), scalar(16, 0)));
      const putChildStep = child.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
      for (let i = 1; i <= 100; i++) {
        const startSec = i * 10 + 1; // [start+1, start+4] overlaps main [start, start+2] by 1s, adds 2s each
        putChildStep.run(i, 15, 3, message(bytes(1, timestamp(startSec)), bytes(7, timestamp(startSec + 3)), bytes(9, usage(5, 1))), null);
      }
      putChildStep.run(101, 132, 3, message(tool('edit_file'), bytes(32, timestamp(2011)), bytes(8, timestamp(2015))), editPayload('/child.js', 7, 2));
      child.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(bytes(1, bytes(4, usage(50, 10, 10))));
    } finally { child.close(); }

    const now1 = 2_100_000; // 2100s -> window cutoff 2040s, but open step at 1950s caps foldCutoff at 1950s
    const reference1 = await collectCliHudMetrics({databasePath:path, now:now1});
    const directRef1 = await collectCliHudMetrics({databasePath:path, now:now1, includeSubagents:false});
    const cached1 = await collectCliHudMetrics({databasePath:path, now:now1, cacheDir});
    assert.equal(cached1.activeMs, reference1.activeMs);
    assert.deepEqual(cached1.edits, reference1.edits);

    const disk1 = JSON.parse(await readFile(join(cacheDir, 'conversation.db.metrics.json'), 'utf8'));
    assert.equal(disk1.snapshot.activeMs, directRef1.activeMs);
    assert.ok(disk1.closedActiveMs > 0);
    assert.ok(disk1.aggregate.combinedClosedActiveMs > disk1.closedActiveMs);
    assert.ok(disk1.intervals.length < 15, `expected folded tail, got ${disk1.intervals.length} intervals`);
    assert.equal('intervals' in disk1.aggregate.children['sub-1.db'], false);
    assert.equal('editFiles' in disk1.aggregate.children['sub-1.db'], false);

    // Complete open step 201 [1950s..1965s] overlapping [1950..1952] and [1960..1962]; activeMs must match uncached reference exactly.
    database.prepare('UPDATE steps SET status = 3, metadata = ? WHERE idx = 201')
      .run(message(tool('run_command'), bytes(32, timestamp(1950)), bytes(8, timestamp(1965))));
    const now2 = 2_200_000; // 2200s -> all steps end <= 2015s < 2140s, everything folds!
    const reference2 = await collectCliHudMetrics({databasePath:path, now:now2});
    const cached2 = await collectCliHudMetrics({databasePath:path, now:now2, cacheDir});
    assert.equal(cached2.activeMs, reference2.activeMs);

    const raw2 = await readFile(join(cacheDir, 'conversation.db.metrics.json'), 'utf8');
    const disk2 = JSON.parse(raw2);
    assert.deepEqual(disk2.intervals, []);
    assert.deepEqual(disk2.aggregate.intervals, []);
    assert.ok(raw2.length < 4096, `expected compact cache (<4KB), got ${raw2.length} bytes`);

    // A newly discovered child with historical overlapping intervals [10s..15s] must not double-count.
    const child2Path = join(folder, 'sub-2.db');
    const child2 = new DatabaseSync(child2Path);
    try {
      identityTables(child2);
      child2.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('traj-sub-2', 'sub-2');
      child2.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', message(bytes(5, 'main'), bytes(8, Buffer.alloc(0)), scalar(16, 0)));
      child2.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)')
        .run(message(bytes(1, timestamp(10)), bytes(7, timestamp(15)), bytes(9, usage(5, 1))));
      child2.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(bytes(1, bytes(4, usage(20, 5, 0))));
    } finally { child2.close(); }

    const reference3 = await collectCliHudMetrics({databasePath:path, now:2_205_000});
    const cached3 = await collectCliHudMetrics({databasePath:path, now:2_205_000, cacheDir});
    assert.equal(cached3.activeMs, reference3.activeMs);
  });
});

test('active-period disk writes are throttled while returning real-time activeMs and flushing on state transitions', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    database.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)')
      .run(message(bytes(1, timestamp(50)), bytes(7, timestamp(55)), bytes(9, usage(10, 2))));
    const cachePath = join(cacheDir, 'conversation.db.metrics.json');

    const start = await collectCliHudMetrics({databasePath:path, now:100_000, cacheDir, runId:'run-1', isActive:true, includeSubagents:false});
    assert.equal(start.activeMs, 5000);
    const mtime0 = (await stat(cachePath, {bigint:true})).mtimeNs;

    // 300ms ticks under 2500ms throttle window: real-time activeMs advances, zero disk rewrites.
    for (const offset of [300, 600, 1200, 2400]) {
      const tick = await collectCliHudMetrics({databasePath:path, now:100_000 + offset, cacheDir, runId:'run-1', isActive:true, includeSubagents:false});
      assert.equal(tick.activeMs, 5000 + offset);
      assert.equal((await stat(cachePath, {bigint:true})).mtimeNs, mtime0);
    }
    const stillDisk0 = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(stillDisk0.activity.at, 100_000);

    // Crossing >= 2500ms flushes to disk.
    const flushed = await collectCliHudMetrics({databasePath:path, now:102_600, cacheDir, runId:'run-1', isActive:true, includeSubagents:false});
    assert.equal(flushed.activeMs, 7600);
    const disk1 = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(disk1.activity.at, 102_600);
    const mtime1 = (await stat(cachePath, {bigint:true})).mtimeNs;

    // Another tick within 2500ms skips write again.
    const mid = await collectCliHudMetrics({databasePath:path, now:103_200, cacheDir, runId:'run-1', isActive:true, includeSubagents:false});
    assert.equal(mid.activeMs, 8200);
    assert.equal((await stat(cachePath, {bigint:true})).mtimeNs, mtime1);

    // Transitioning active -> idle flushes immediately without losing elapsed active time.
    const stopped = await collectCliHudMetrics({databasePath:path, now:103_500, cacheDir, runId:'run-1', isActive:false, includeSubagents:false});
    assert.equal(stopped.activeMs, 8500);
    assert.equal(stopped.isActive, false);
    const disk2 = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(disk2.activity.at, 103_500);
    assert.equal(disk2.activity.isActive, false);
  });
});

test('cache maintenance removes stale orphan .tmp and legacy .db.identity.json on a low-frequency schedule', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    database.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)')
      .run(message(bytes(1, timestamp(10)), bytes(7, timestamp(12)), bytes(9, usage(10, 2))));
    await mkdir(cacheDir, {recursive:true});

    const baseNow = 1_800_000_000_000;
    const staleTmp = join(cacheDir, 'orphan.db.metrics.json.123.abc.tmp');
    const freshTmp = join(cacheDir, 'active.db.metrics.json.456.def.tmp');
    const legacyId = join(cacheDir, 'legacy.db.identity.json');
    await Promise.all([
      writeFile(staleTmp, '{}'),
      writeFile(freshTmp, '{}'),
      writeFile(legacyId, '{}'),
    ]);
    await utimes(staleTmp, (baseNow - 15 * 60_000) / 1000, (baseNow - 15 * 60_000) / 1000);
    await utimes(freshTmp, (baseNow - 60_000) / 1000, (baseNow - 60_000) / 1000);

    await collectCliHudMetrics({databasePath:path, now:baseNow, cacheDir, runId:'r1', isActive:true, includeSubagents:false});
    let files = await readdir(cacheDir);
    assert.equal(files.includes('orphan.db.metrics.json.123.abc.tmp'), false);
    assert.equal(files.includes('legacy.db.identity.json'), false);
    assert.equal(files.includes('active.db.metrics.json.456.def.tmp'), true);

    // Within 10-minute cooldown, cleanup is throttled even when a write occurs.
    const staleTmp2 = join(cacheDir, 'orphan2.db.metrics.json.789.ghi.tmp');
    await writeFile(staleTmp2, '{}');
    await utimes(staleTmp2, (baseNow - 20 * 60_000) / 1000, (baseNow - 20 * 60_000) / 1000);
    await collectCliHudMetrics({databasePath:path, now:baseNow + 5 * 60_000, cacheDir, runId:'r1', isActive:false, includeSubagents:false});
    files = await readdir(cacheDir);
    assert.equal(files.includes('orphan2.db.metrics.json.789.ghi.tmp'), true);

    // After 10-minute cooldown passes and a write occurs, stale .tmp is removed.
    await collectCliHudMetrics({databasePath:path, now:baseNow + 11 * 60_000, cacheDir, runId:'r1', isActive:true, includeSubagents:false});
    files = await readdir(cacheDir);
    assert.equal(files.includes('orphan2.db.metrics.json.789.ghi.tmp'), false);
  });
});

test('discoverSubagents short-circuits via folder mtime and TTL cache, and invalidates on expiry or folder change', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    const folder = join(path, '..');
    const initDb = (db, id, metaBytes = Buffer.alloc(0)) => {
      db.exec('CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB); CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS trajectory_meta(trajectory_id TEXT, cascade_id TEXT); CREATE TABLE IF NOT EXISTS trajectory_metadata_blob(id TEXT, data BLOB);');
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(`traj-${id}`, id);
      db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', metaBytes);
    };
    initDb(database, 'main');
    database.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)')
      .run(message(bytes(1, timestamp(10)), bytes(7, timestamp(12)), bytes(9, usage(10, 2))));

    const createChild = (name, tokens) => {
      const sibling = new DatabaseSync(join(folder, `${name}.db`));
      try {
        initDb(sibling, name, message(bytes(5, 'main'), bytes(8, Buffer.alloc(0)), scalar(16, 0)));
        sibling.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)')
          .run(message(bytes(1, timestamp(20)), bytes(7, timestamp(22)), bytes(9, usage(10, 2))));
        sibling.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(bytes(1, bytes(4, usage(tokens, 5, 0))));
      } finally { sibling.close(); }
    };
    createChild('child-a', 100);
    await mkdir(cacheDir, {recursive:true});

    const indexPath = join(cacheDir, 'identity-index.json');
    const first = await collectCliHudMetrics({databasePath:path, now:500_000, cacheDir, runId:'r1', isActive:false});
    assert.equal(first.subagentMetrics.count, 1);
    assert.equal(first.subagentMetrics.input, 100);

    // Delete identity-index.json (in cacheDir, leaving conversations folder mtime untouched).
    // Within 3000ms TTL, discoverSubagents must short-circuit without recreating identity-index.json.
    await unlink(indexPath);
    const cachedHit = await collectCliHudMetrics({databasePath:path, now:501_500, cacheDir, runId:'r1', isActive:false});
    assert.equal(cachedHit.subagentMetrics.count, 1);
    assert.equal(cachedHit.subagentMetrics.input, 100);
    assert.equal((await readdir(cacheDir)).includes('identity-index.json'), false);

    // Once TTL (>= 3000ms) expires, discoverSubagents re-scans and rebuilds identity-index.json.
    const expired = await collectCliHudMetrics({databasePath:path, now:503_500, cacheDir, runId:'r1', isActive:false});
    assert.equal(expired.subagentMetrics.count, 1);
    assert.equal((await readdir(cacheDir)).includes('identity-index.json'), true);

    // Adding a new child changes folder mtime and invalidates cache immediately even within TTL.
    await unlink(indexPath);
    createChild('child-b', 80);
    const invalidated = await collectCliHudMetrics({databasePath:path, now:504_000, cacheDir, runId:'r1', isActive:false});
    assert.equal(invalidated.subagentMetrics.count, 2);
    assert.equal(invalidated.subagentMetrics.input, 180);
    assert.equal((await readdir(cacheDir)).includes('identity-index.json'), true);
  });
});

test('cli-hud-proto fast 53-bit Number varint path matches BigInt boundaries and error handling', () => {
  const safeValues = [
    0, 1, 127, 128, 16383, 16384, 2097151, 2097152, 268435455, 268435456,
    34359738367, 4398046511103, 562949953421311, // max 7-byte (2^49 - 1)
    562949953421312, // min 8-byte (2^49)
    Number.MAX_SAFE_INTEGER, // 2^53 - 1 (8-byte varint)
  ];
  for (const expected of safeValues) {
    const decoded = fields(scalar(1, expected));
    const value = first(decoded, 1);
    assert.equal(typeof value, 'number');
    assert.equal(value, expected);
    assert.equal(counter(decoded, 1), expected);
  }

  const bigValues = [
    BigInt(Number.MAX_SAFE_INTEGER) + 1n, // 2^53 (8-byte varint -> BigInt)
    (1n << 62n) + 12345n,
    18446744073709551615n, // 10-byte -1
  ];
  for (const expected of bigValues) {
    const decoded = fields(scalar(1, expected));
    const value = first(decoded, 1);
    assert.equal(typeof value, 'bigint');
    assert.equal(value, expected);
    assert.throws(() => counter(decoded, 1), /Invalid CLI metric counter/);
  }

  // Overlong 10-byte encoding of 0 stays safe Number 0; 11-byte and truncated varints throw.
  const overlongZero = Buffer.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00]);
  assert.equal(first(fields(overlongZero), 1), 0);
  const elevenBytes = Buffer.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]);
  assert.throws(() => fields(elevenBytes), /Incomplete CLI metric protobuf/);
  for (const len of [1, 2, 3, 4, 5, 7, 8, 10]) {
    const truncated = Buffer.from([0x08, ...new Array(len).fill(0x80)]);
    assert.throws(() => fields(truncated), /Incomplete CLI metric protobuf/);
  }
});

test('terminal step statuses (CLEARED/CANCELED/INVALID/INTERRUPTED) stay closed and fold cleanly while non-terminal steps remain open', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    const tool = name => bytes(4, bytes(2, name));
    const putStep = database.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
    // Historical cleared(5), canceled(6), invalid(4), interrupted(12) steps must NOT pin openStepMinStart.
    putStep.run(1, 15, 5, message(bytes(1, timestamp(10)), bytes(7, timestamp(15)), bytes(9, usage(10, 2))), null);
    putStep.run(2, 132, 6, message(tool('run_command'), bytes(32, timestamp(20)), bytes(8, timestamp(24))), null);
    putStep.run(3, 132, 4, message(tool('read_file'), bytes(32, timestamp(30)), bytes(8, timestamp(32))), null);
    putStep.run(4, 132, 12, message(tool('run_command'), bytes(32, timestamp(40)), bytes(8, timestamp(43))), null);
    // Active generating(8) step at 200s stays open until terminal.
    putStep.run(5, 15, 8, message(bytes(1, timestamp(200)), bytes(9, usage(1, 0))), null);

    const firstRes = await collectCliHudMetrics({databasePath:path, now:300_000, cacheDir, includeSubagents:false});
    assert.equal(firstRes.activeMs, 14_000); // 5 + 4 + 2 + 3 s

    const cachePath = join(cacheDir, 'conversation.db.metrics.json');
    const disk1 = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.deepEqual(disk1.cursor.openSteps, [5]);
    assert.equal(disk1.cursor.openStepMinStart, 200_000);
    assert.equal(disk1.closedActiveMs, 14_000);
    assert.deepEqual(disk1.intervals, []);

    // Transition step 5 from GENERATING(8) -> CANCELED(6) with completion at 205s.
    database.prepare('UPDATE steps SET status = 6, metadata = ? WHERE idx = 5')
      .run(message(bytes(1, timestamp(200)), bytes(7, timestamp(205)), bytes(9, usage(1, 0))));
    const secondRes = await collectCliHudMetrics({databasePath:path, now:300_500, cacheDir, includeSubagents:false});
    assert.equal(secondRes.activeMs, 19_000);
    const disk2 = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.deepEqual(disk2.cursor.openSteps, []);
    assert.equal(disk2.closedActiveMs, 19_000);
    assert.deepEqual(disk2.intervals, []);

    // Legacy bloated v7 cache (>500 openSteps) self-heals cleanly while keeping observed activity.
    disk2.cursor.openSteps = Array.from({length: 600}, (_, i) => i + 1);
    disk2.observed = [[310_000, 312_000]];
    disk2.stamp.main.modified -= 1;
    await writeFile(cachePath, JSON.stringify(disk2));
    const healed = await collectCliHudMetrics({databasePath:path, now:315_000, cacheDir, includeSubagents:false});
    assert.equal(healed.activeMs, 21_000);
    const disk3 = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.deepEqual(disk3.cursor.openSteps, []);
  });
});

test('active DB updates still short-circuit discoverSubagents once main identity is confirmed', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    const folder = join(path, '..');
    const initDb = (db, id, metaBytes = Buffer.alloc(0)) => {
      db.exec('CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB); CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS trajectory_meta(trajectory_id TEXT, cascade_id TEXT); CREATE TABLE IF NOT EXISTS trajectory_metadata_blob(id TEXT, data BLOB);');
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(`traj-${id}`, id);
      db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', metaBytes);
    };
    initDb(database, 'main');
    database.exec('PRAGMA journal_mode = WAL');
    database.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)')
      .run(message(bytes(1, timestamp(10)), bytes(7, timestamp(12)), bytes(9, usage(10, 2))));
    database.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(bytes(1, bytes(4, usage(100, 10, 0))));
    await mkdir(cacheDir, {recursive:true});

    const firstRes = await collectCliHudMetrics({databasePath:path, now:600_000, cacheDir, runId:'r1', isActive:true});
    assert.equal(firstRes.input, 100);
    const indexPath = join(cacheDir, 'identity-index.json');
    await unlink(indexPath);

    // Mutate main DB within TTL without changing folder mtime: discovery must stay short-circuited!
    database.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(bytes(1, bytes(4, usage(50, 5, 0))));
    const activeUpdate = await collectCliHudMetrics({databasePath:path, now:600_500, cacheDir, runId:'r1', isActive:true});
    assert.equal(activeUpdate.input, 150);
    assert.equal((await readdir(cacheDir)).includes('identity-index.json'), false);

    // Creating a new child DB changes folder mtime and triggers immediate discovery even during active updates.
    const child = new DatabaseSync(join(folder, 'child-active.db'));
    try {
      initDb(child, 'child-active', message(bytes(5, 'main'), bytes(8, Buffer.alloc(0)), scalar(16, 0)));
      child.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(bytes(1, bytes(4, usage(40, 4, 0))));
    } finally { child.close(); }
    const discovered = await collectCliHudMetrics({databasePath:path, now:600_800, cacheDir, runId:'r1', isActive:true});
    assert.equal(discovered.subagentMetrics.count, 1);
    assert.equal(discovered.subagentMetrics.input, 40);
  });
});

test('clock rollback keeps foldedBefore monotonic and re-anchors active observed tracking without negative intervals', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    database.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)')
      .run(message(bytes(1, timestamp(100)), bytes(7, timestamp(105)), bytes(9, usage(10, 2))));
    const cachePath = join(cacheDir, 'conversation.db.metrics.json');

    const t1 = await collectCliHudMetrics({databasePath:path, now:500_000, cacheDir, runId:'r1', isActive:true, includeSubagents:false});
    assert.equal(t1.activeMs, 5_000);
    const disk1 = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(disk1.foldedBefore, 105_000);

    // Clock rolls back 100s while active: no negative interval, activity.at re-anchors to 400_000.
    const t2 = await collectCliHudMetrics({databasePath:path, now:400_000, cacheDir, runId:'r1', isActive:true, includeSubagents:false});
    assert.equal(t2.activeMs, 5_000);
    const disk2 = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(disk2.activity.at, 400_000);
    assert.equal(disk2.foldedBefore, 105_000);

    // Subsequent forward tick accumulates observed time from re-anchored 400_000.
    const t3 = await collectCliHudMetrics({databasePath:path, now:401_200, cacheDir, runId:'r1', isActive:true, includeSubagents:false});
    assert.equal(t3.activeMs, 6_200);
  });
});

test('selective proto scanner, carriedTokens, and multi-ask_question manual checkpoint match exact wire semantics', async () => {
  // 1. Selective fields() and scanFields() with mixed wire types (0, 1, 2, 5) and 10-byte negative varint
  const fixed64 = Buffer.concat([integer(3 * 8 + 1), Buffer.alloc(8, 0xaa)]);
  const fixed32 = Buffer.concat([integer(4 * 8 + 5), Buffer.alloc(4, 0xbb)]);
  const payload = message(
    scalar(1, 42),
    bytes(2, 'hello-world'),
    fixed64,
    fixed32,
    scalar(5, 18446744073709551615n),
    bytes(6, message(scalar(1, 123), scalar(2, 500_000_000))),
  );
  const picked = fields(payload, new Set([2, 6]));
  assert.equal(picked.size, 2);
  assert.equal(picked.has(1), false);
  assert.equal(utf8Slice(first(picked, 2)), 'hello-world');
  assert.equal(bytesEqualAscii(first(picked, 2), 0, 11, 'hello-world'), true);
  assert.equal(bytesEqualAscii(first(picked, 2), 0, 11, 'hello-worlD'), false);
  const tsBytes = first(picked, 6);
  assert.equal(readTimestampMs(tsBytes, 0, tsBytes.length), 123_500);

  const visited = [];
  scanFields(payload, 0, payload.length, (n, w) => visited.push([n, w]));
  assert.deepEqual(visited, [[1, 0], [2, 2], [3, 1], [4, 5], [5, 0], [6, 2]]);

  // 2. carriedTokens covering CapturedUserRequests, artifacts, subagent snapshots, tasks, and ignored fields
  const cpMap = fields(message(
    bytes(19, 'ignored-when-30-present-1234567890'),
    bytes(30, message(bytes(1, '12345678'), bytes(9, 'ignored-field'))), // 8 bytes
    bytes(14, message(bytes(1, 'name'), bytes(2, 'ignored'), bytes(3, 'uri123'))), // 4 + 6 = 10 bytes
    bytes(20, message(
      bytes(4, message(bytes(1, 'sp1'), bytes(2, 'sp22'))), // 3 + 4 = 7 bytes
      bytes(5, message(bytes(1, 'r1'), bytes(2, 'r22'), bytes(3, 'a1'), bytes(3, 'b22'))), // 2 + 3 + 2 + 3 = 10 bytes
    )),
    bytes(21, message(bytes(1, 't1'), bytes(2, 't2'), bytes(3, 't3'), bytes(4, 't4'), bytes(5, 'skip'), bytes(7, 't77'))), // 2+2+2+2+3 = 11 bytes
  ));
  assert.equal(carriedTokens(cpMap), Math.floor((8 + 10 + 7 + 10 + 11) / 4)); // floor(46 / 4) = 11

  // 3. manualCheckpoint skips multiple ask_question tool steps (both tag 4 and tag 29) and handles system sub-entries
  await fixture(async ({database, path}) => {
    const sysGroup = message(scalar(2, 1), scalar(4, 300),
      bytes(5, message(bytes(1, 'skills'), scalar(3, 50))),
      bytes(5, message(bytes(1, 'flows'), scalar(3, 30))));
    const convGroup = message(scalar(2, 7), scalar(4, 500));
    const chat = message(
      bytes(4, usage(400, 17, 500)),
      bytes(9, bytes(10, message(scalar(1, 1100), bytes(3, message(bytes(1, sysGroup), bytes(1, convGroup)))))),
    );
    database.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, message(scalar(2, 10), bytes(1, chat)));
    const putStep = database.prepare('INSERT INTO steps VALUES (?, ?, 3, ?, ?)');
    const command = bytes(2, bytes(27, bytes(1, bytes(1, 'compact'))));
    putStep.run(11, 14, null, bytes(19, bytes(3, command)));
    // Two intervening ask_question tool steps (one via tag 4, one via tag 29)
    putStep.run(12, 132, bytes(4, bytes(2, 'ask_question')), null);
    putStep.run(13, 132, bytes(29, bytes(2, 'ask_question')), null);
    // Checkpoint with two retries: first has usage, second has no usage -> first retry's usage wins
    const summaryUsage = message(scalar(2, 50), scalar(3, 120), scalar(9, 20));
    const cpMeta = message(bytes(28, bytes(2, summaryUsage)), bytes(28, bytes(3, 'retry-without-usage')));
    const checkpoint = message(scalar(17, 1), bytes(5, 'fallback'), bytes(19, '12345678'));
    putStep.run(14, 23, cpMeta, bytes(30, checkpoint));

    const {context} = await collectCliHudMetrics({databasePath:path});
    // marker overhead = 300 (sysGroup), summary = 100, carried = 2 -> 402
    assert.equal(context.used, 402);
    assert.equal(context.isEstimate, true);
  });
});

test('in-memory metrics cache skips .metrics.json disk reads when unchanged, isolates concurrent calls, and invalidates on external edit', async () => {
  await fixture(async ({database, path, cacheDir}) => {
    database.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)')
      .run(message(bytes(1, timestamp(20)), bytes(7, timestamp(25)), bytes(9, usage(10, 2))));
    database.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(bytes(1, bytes(4, usage(300, 40, 100))));

    const initial = await collectCliHudMetrics({databasePath:path, now:100_000, cacheDir, runId:'run-mem', isActive:true, includeSubagents:false});
    assert.equal(initial.input, 400);
    assert.equal(initial.activeMs, 5000);

    const cachePath = join(cacheDir, 'conversation.db.metrics.json');
    // Remove read permission on .metrics.json while keeping stat metadata unchanged;
    // hot memory cache must serve exact results without calling readFile.
    await chmod(cachePath, 0o000);
    try {
      const [a, b, c] = await Promise.all([
        collectCliHudMetrics({databasePath:path, now:100_500, cacheDir, runId:'run-mem', isActive:true, includeSubagents:false}),
        collectCliHudMetrics({databasePath:path, now:101_000, cacheDir, runId:'run-mem', isActive:true, includeSubagents:false}),
        collectCliHudMetrics({databasePath:path, now:101_500, cacheDir, runId:'other-run', isActive:true, includeSubagents:false}),
      ]);
      assert.equal(a.input, 400);
      assert.equal(a.activeMs, 5500);
      assert.equal(b.activeMs, 6000);
      assert.equal(c.activeMs, 5000);
    } finally {
      await chmod(cachePath, 0o600);
    }

    // External modification to .metrics.json invalidates memory cache immediately.
    const raw = JSON.parse(await readFile(cachePath, 'utf8'));
    raw.observed = [[200_000, 203_000]];
    await writeFile(cachePath, JSON.stringify(raw));
    const refreshed = await collectCliHudMetrics({databasePath:path, now:205_000, cacheDir, runId:'run-2', isActive:false, includeSubagents:false});
    assert.equal(refreshed.activeMs, 8000);
  });
});
