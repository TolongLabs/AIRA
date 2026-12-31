import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { pruneRecords } from '../../src/records/retention.js'
import type { Storage } from '../../src/storage/database.js'
import { applyMigrations, planMigrations, readMigrations } from '../../src/storage/migrate.js'
import { photoPreparationFailureSchema } from '../../src/turn/photo-resolution-types.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

// The Migration suite (docs/trd/storage.md#tests). It runs in CI on every change.

interface Baseline {
  releasedVersion: number
}

const baseline = JSON.parse(readFileSync(join(import.meta.dirname, 'baseline.json'), 'utf8')) as Baseline

// Statements that break a previous release that is still running on the same file.
const REMOVES = /\b(DROP\s+(TABLE|COLUMN|INDEX|VIEW|TRIGGER)|RENAME\s+(TO|COLUMN)|ALTER\s+TABLE\s+\w+\s+DROP)\b/i

function addFirstFaults(sql: string): string[] {
  if (/^--\s*manual\b/i.test(sql)) return []
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .filter((line) => REMOVES.test(line))
}

function tables(storage: Storage): { name: string; strict: number }[] {
  return storage.read(
    (db) =>
      db
        .prepare(
          // A full-text index is a virtual table with shadow tables. SQLite does not let either be strict.
          `SELECT name, strict FROM pragma_table_list
           WHERE schema = 'main' AND name NOT LIKE 'sqlite_%' AND type = 'table' AND name NOT LIKE 'memory_fts%'`
        )
        .all() as { name: string; strict: number }[]
  )
}

function scratchMigrations(files: Record<string, string>): string {
  const dir = join(tmpDir(), 'migrations')
  mkdirSync(dir)
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql)
  return dir
}

describe('migrations from an empty file', () => {
  it('applies every migration and records each with its checksum', () => {
    const storage = tmpStorage({ migrate: false })
    const migrations = readMigrations()
    expect(migrations.length).toBeGreaterThan(0)
    expect(applyMigrations(storage)).toEqual(migrations.map((migration) => migration.version))
    const rows = storage.read((db) => db.prepare('SELECT version, checksum FROM schema_migration').all())
    expect(rows).toEqual(migrations.map(({ version, checksum }) => ({ version, checksum })))
    expect(() => storage.check()).not.toThrow()
  })

  it('declares every table strict', () => {
    const storage = tmpStorage()
    const loose = tables(storage).filter((table) => table.strict !== 1)
    expect(loose).toEqual([])
  })

  it('creates the tables the persistence contract names', () => {
    const storage = tmpStorage()
    const names = tables(storage).map((table) => table.name)
    for (const name of [
      'inbound_message',
      'turn',
      'memory_job',
      'backup_run',
      'schema_migration',
      'file',
      'chat',
      'identity',
      'setting',
      'setting_change',
      'chat_state',
      'model_call',
      'tool_call',
      'job_run',
      'failure_diagnostics',
      'tool_result',
      'receipt',
      'reminder',
      'spend',
      'memory_item',
      'memory_embedding',
      'memory_cursor',
      'memory_event'
    ]) {
      expect(names).toContain(name)
    }
  })

  it('does nothing on a second run', () => {
    const storage = tmpStorage()
    expect(applyMigrations(storage)).toEqual([])
    expect(planMigrations(storage)).toEqual({ pending: [], newer: [] })
  })
})

describe('policy tool call audit migration', () => {
  it('preserves existing tool IDs and social children, admits policy and remains readable by previous schema', () => {
    const storage = tmpStorage({ migrate: false })
    const migrations = readMigrations()
    const previous = migrations.filter((m) => m.version <= 21)
    applyMigrations(storage, previous)
    storage.tx((db) => {
      db.exec(`INSERT INTO turn (turn_id, chat_id, sender_id, kind, state, stage, received_at)
        VALUES ('fixture-turn','fixture-chat','fixture-member','reply','running','run','2026-01-01');
        INSERT INTO tool_call (id,turn_id,tool,source,started_at,duration_ms,outcome)
        VALUES (7,'fixture-turn','read_post','model','2026-01-01',2,'ok');
        INSERT INTO social_turn_lookup (tool_call_id,ordinal,started_at,elapsed_ms,platform,input_form,outcome,attempts)
        VALUES (7,0,'2026-01-01',2,'fixture','url','ok','[]');`)
    })
    expect(
      applyMigrations(
        storage,
        migrations.filter((m) => m.version <= 22)
      )
    ).toEqual([22])
    storage.tx((db) => {
      db.exec(`INSERT INTO tool_call (turn_id,tool,source,started_at,duration_ms,outcome)
        VALUES ('fixture-turn','send_photo','policy','2026-01-01',3,'ok');`)
    })
    expect(storage.read((db) => db.prepare('SELECT id,source FROM tool_call ORDER BY id').all())).toEqual([
      { id: 7, source: 'model' },
      { id: 8, source: 'policy' }
    ])
    expect(storage.read((db) => db.prepare('SELECT tool_call_id,ordinal FROM social_turn_lookup').all())).toEqual([
      { tool_call_id: 7, ordinal: 0 }
    ])
    expect(storage.read((db) => db.prepare('PRAGMA foreign_key_check').all())).toEqual([])
    expect(applyMigrations(storage, previous)).toEqual([])
    storage.tx((db) => {
      db.exec(
        "INSERT INTO tool_call (turn_id,tool,source,started_at,duration_ms,outcome) VALUES ('fixture-turn','web_search','command','2026-01-01',1,'ok')"
      )
    })
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM tool_call').pluck().get())).toBe(3)
  })
})

describe('photo resolution migration', () => {
  it('adds nullable decisions without changing old ingress writes, reads or foreign keys', () => {
    const storage = tmpStorage({ migrate: false })
    const migrations = readMigrations().filter((m) => m.version <= 23)
    const previous = migrations.filter((m) => m.version <= 22)
    applyMigrations(storage, previous)
    const insert = (mid: string) =>
      storage.tx((db) =>
        db
          .prepare(
            `INSERT INTO web_photo_ingress
        (chat_id,inbound_mid,sender_id,route_id,evidence_hash,disposition,origin,created_at,deadline,forget_epoch,intent_kind)
        VALUES ('fixture-chat',?,'fixture-member','fixture-route',?,'owned','natural','2026-01-01','2026-01-02',0,'ambiguous')`
          )
          .run(mid, 'a'.repeat(64))
      )
    insert('before')
    storage.tx((db) =>
      db.exec(`INSERT INTO web_photo_clarification
      (chat_id,sender_id,origin_mid,route_id,forget_epoch,expires_at,prompt,choices)
      VALUES ('fixture-chat','fixture-member','before','fixture-route',0,'2026-01-02','fixture','[]')`)
    )
    expect(applyMigrations(storage, migrations)).toEqual([23])
    expect(applyMigrations(storage, previous)).toEqual([])
    insert('after')
    expect(
      storage.read((db) =>
        db
          .prepare(
            'SELECT intent_kind,gate_kind,resolution_state,resolution_plan,resolution_source,requested_count,continuation_consumed_by FROM web_photo_ingress ORDER BY inbound_mid'
          )
          .all()
      )
    ).toEqual(
      Array.from({ length: 2 }, () => ({
        intent_kind: 'ambiguous',
        gate_kind: null,
        resolution_state: null,
        resolution_plan: null,
        resolution_source: null,
        requested_count: null,
        continuation_consumed_by: null
      }))
    )
    expect(() => storage.tx((db) => db.exec('UPDATE web_photo_ingress SET requested_count=4'))).toThrow(/CHECK/)
    expect(storage.read((db) => db.prepare('SELECT origin_mid FROM web_photo_clarification').pluck().all())).toEqual([
      'before'
    ])
    storage.check()
  })

  it('scrubs new resolution plans when an older release forgets, prunes or cancels', () => {
    const storage = tmpStorage({ migrate: false })
    const migrations = readMigrations().filter((m) => m.version <= 23)
    const previous = migrations.filter((m) => m.version <= 22)
    applyMigrations(storage, previous)
    expect(applyMigrations(storage, migrations)).toEqual([23])
    expect(applyMigrations(storage, previous)).toEqual([])
    storage.tx((db) => {
      const insert = db.prepare(`INSERT INTO web_photo_ingress
        (chat_id,inbound_mid,sender_id,route_id,evidence_hash,disposition,origin,created_at,deadline,forget_epoch,
        intent_kind,gate_kind,resolution_state,resolution_source,resolution_plan,requested_count)
        VALUES (?,?,'fixture-member','fixture-route',?,'owned','natural',?,'2026-01-02',0,
        'ambiguous','candidate','authorized','model','{"decision":"photo"}',1)`)
      for (const [chat, mid, at] of [
        ['forget-chat', 'forget', '2026-01-01'],
        ['fixture-chat', 'prune', '2026-01-01'],
        ['fixture-chat', 'cancel', '2026-01-02'],
        ['fixture-chat', 'keep', '2026-01-02']
      ])
        insert.run(chat, mid, 'a'.repeat(64), at)
      // These are the old release's SQL statements, which do not know resolution_plan.
      db.prepare(
        `UPDATE web_photo_ingress SET subject=NULL,depiction=NULL,subject_evidence=NULL,
        cancelled_at=coalesce(cancelled_at,?) WHERE chat_id=? AND disposition='owned'`
      ).run('2026-01-03', 'forget-chat')
      db.prepare(
        `UPDATE web_photo_ingress SET subject=NULL,depiction=NULL,subject_evidence=NULL,
        cancelled_at=coalesce(cancelled_at,?) WHERE created_at<? AND disposition='owned'`
      ).run('2026-01-03', '2026-01-02')
      db.prepare(`UPDATE web_photo_ingress SET cancelled_at=coalesce(cancelled_at,?) WHERE inbound_mid=?`).run(
        '2026-01-03',
        'cancel'
      )
    })
    expect(
      storage.read((db) =>
        db
          .prepare(
            'SELECT inbound_mid,resolution_plan,resolution_state,cancelled_at FROM web_photo_ingress ORDER BY inbound_mid'
          )
          .all()
      )
    ).toEqual([
      ...['cancel', 'forget'].map((inbound_mid) => ({
        inbound_mid,
        resolution_plan: null,
        resolution_state: 'authorized',
        cancelled_at: '2026-01-03'
      })),
      {
        inbound_mid: 'keep',
        resolution_plan: '{"decision":"photo"}',
        resolution_state: 'authorized',
        cancelled_at: null
      },
      { inbound_mid: 'prune', resolution_plan: null, resolution_state: 'authorized', cancelled_at: '2026-01-03' }
    ])
    storage.check()
  })

  it('preserves old tool audit writes and restricts typed photo failure reasons to the shared enum', () => {
    const storage = tmpStorage({ migrate: false })
    const migrations = readMigrations().filter((m) => m.version <= 23)
    const previous = migrations.filter((m) => m.version <= 22)
    applyMigrations(storage, previous)
    storage.tx((db) =>
      db.exec(
        `INSERT INTO turn (turn_id,chat_id,sender_id,kind,state,stage,received_at)
        VALUES ('fixture-turn','fixture-chat','fixture-member','reply','running','run','2026-01-01')`
      )
    )
    const legacyWrite = () =>
      storage.tx((db) =>
        db.exec(
          `INSERT INTO tool_call (turn_id,tool,source,started_at,duration_ms,outcome)
        VALUES ('fixture-turn','send_photo','policy','2026-01-01',1,'timeout')`
        )
      )
    legacyWrite()
    expect(applyMigrations(storage, migrations)).toEqual([23])
    expect(applyMigrations(storage, previous)).toEqual([])
    legacyWrite()
    expect(
      storage.read((db) =>
        db.prepare('SELECT photo_failure_reason,photo_provider_diagnostics FROM tool_call ORDER BY id').all()
      )
    ).toEqual(Array.from({ length: 2 }, () => ({ photo_failure_reason: null, photo_provider_diagnostics: null })))
    const typedWrite = (reason: string) =>
      storage.tx((db) =>
        db
          .prepare(
            `INSERT INTO tool_call (turn_id,tool,source,started_at,duration_ms,outcome,photo_failure_reason)
        VALUES ('fixture-turn','send_photo','policy','2026-01-01',1,'error',?)`
          )
          .run(reason)
      )
    for (const reason of photoPreparationFailureSchema.options) expect(typedWrite(reason).changes).toBe(1)
    expect(() => typedWrite('unrecognized_reason')).toThrow(/CHECK/)
    const diagnostic = JSON.stringify([
      { provider: 'fixture', elapsedMs: 42, candidates: 2, eligible: 1, outcome: 'ok' }
    ])
    storage.tx((db) => db.prepare('UPDATE tool_call SET photo_provider_diagnostics=? WHERE id=1').run(diagnostic))
    expect(
      storage.read((db) => db.prepare('SELECT photo_provider_diagnostics FROM tool_call WHERE id=1').pluck().get())
    ).toBe(diagnostic)
    expect(() =>
      storage.tx((db) => db.prepare('UPDATE tool_call SET photo_provider_diagnostics=? WHERE id=1').run('not JSON'))
    ).toThrow(/CHECK/)
    storage.check()
  })
})

describe('assistant quote migration', () => {
  it('defaults historical and legacy-written ingress to no selected quote retry without backfilling quote identity', () => {
    const storage = tmpStorage({ migrate: false })
    const migrations = readMigrations().filter((m) => m.version <= 24)
    const prior = migrations.filter((m) => m.version <= 23)
    applyMigrations(storage, prior)
    const legacyInsert = (mid: string) =>
      storage.tx((db) =>
        db
          .prepare(
            `INSERT INTO web_photo_ingress
      (chat_id,inbound_mid,sender_id,route_id,evidence_hash,disposition,created_at,deadline,forget_epoch)
      VALUES ('fixture-chat',?,'fixture-member','fixture-route',?,'pass','2026-01-01','2026-01-02',0)`
          )
          .run(mid, 'a'.repeat(64))
      )
    legacyInsert('before')
    expect(applyMigrations(storage, migrations)).toEqual([24])
    expect(applyMigrations(storage, prior)).toEqual([])
    legacyInsert('after')
    expect(
      storage.read((db) =>
        db.prepare('SELECT quote_hash,selected_quote_retry FROM web_photo_ingress ORDER BY inbound_mid').all()
      )
    ).toEqual([
      { quote_hash: null, selected_quote_retry: 0 },
      { quote_hash: null, selected_quote_retry: 0 }
    ])
    expect(() => storage.tx((db) => db.prepare('UPDATE web_photo_ingress SET selected_quote_retry=2').run())).toThrow(
      /CHECK/
    )
    storage.check()
  })
})

describe('migration ledger', () => {
  const first = 'CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT;'

  it('stops when an applied migration file changed', () => {
    const storage = tmpStorage({ migrate: false })
    applyMigrations(storage, readMigrations(scratchMigrations({ '0001_note.sql': first })))
    const changed = readMigrations(scratchMigrations({ '0001_note.sql': first + '\n-- edited' }))
    expect(() => applyMigrations(storage, changed)).toThrow(/0001_note changed after it was applied/)
  })

  it('applies a failing migration not at all, and records nothing for it', () => {
    const storage = tmpStorage({ migrate: false })
    const dir = scratchMigrations({
      '0001_note.sql': first,
      '0002_broken.sql': 'CREATE TABLE half (id INTEGER PRIMARY KEY) STRICT; INSERT INTO missing VALUES (1);'
    })
    expect(() => applyMigrations(storage, readMigrations(dir))).toThrow(/no such table: missing/)
    expect(storage.read((db) => db.prepare('SELECT version FROM schema_migration').pluck().all())).toEqual([1])
    expect(tables(storage).map((table) => table.name)).not.toContain('half')
  })

  it('refuses a gap or a badly named file', () => {
    expect(() => readMigrations(scratchMigrations({ '0001_a.sql': first, '0003_c.sql': first }))).toThrow(/no gap/)
    expect(() => readMigrations(scratchMigrations({ 'first.sql': first }))).toThrow(/NNNN_name\.sql/)
  })

  it('lets an older release start on a schema a newer release migrated', () => {
    const storage = tmpStorage({ migrate: false })
    const newer = scratchMigrations({
      '0001_note.sql': first,
      '0002_more.sql': "ALTER TABLE note ADD COLUMN tag TEXT NOT NULL DEFAULT '';"
    })
    applyMigrations(storage, readMigrations(newer))
    const older = readMigrations(scratchMigrations({ '0001_note.sql': first }))
    expect(planMigrations(storage, older)).toEqual({ pending: [], newer: [2] })
    expect(applyMigrations(storage, older)).toEqual([])
  })

  it('treats line endings as equal when it checks a checksum', () => {
    const unix = readMigrations(scratchMigrations({ '0001_note.sql': first + '\n' }))
    const windows = readMigrations(scratchMigrations({ '0001_note.sql': first + '\r\n' }))
    expect(unix[0]?.checksum).toBe(windows[0]?.checksum)
  })
})

describe('add first, remove later', () => {
  it('no migration removes or renames what a running release may still use', () => {
    const faults = readMigrations().flatMap((migration) =>
      addFirstFaults(migration.sql).map((line) => `${migration.version}: ${line.trim()}`)
    )
    expect(faults).toEqual([])
  })

  it('the check catches a removal and accepts a release marked manual', () => {
    expect(addFirstFaults('ALTER TABLE turn DROP COLUMN stage;')).toHaveLength(1)
    expect(addFirstFaults('ALTER TABLE turn RENAME TO turns;')).toHaveLength(1)
    expect(addFirstFaults('DROP TABLE turn;')).toHaveLength(1)
    expect(addFirstFaults('-- manual: rehearsed restore\nDROP TABLE turn;')).toEqual([])
    expect(addFirstFaults('ALTER TABLE turn ADD COLUMN note TEXT; -- we do not DROP TABLE here')).toEqual([])
  })

  it('rows written by the previous release survive every later migration', () => {
    // The seed holds rows as the released schema stored them. There is no seed before the first release.
    const seedFile = join(import.meta.dirname, `seed-${String(baseline.releasedVersion).padStart(4, '0')}.sql`)
    const migrations = readMigrations()
    expect(baseline.releasedVersion).toBeLessThanOrEqual(migrations.length)
    expect(existsSync(seedFile)).toBe(baseline.releasedVersion > 0)

    const storage = tmpStorage({ migrate: false })
    applyMigrations(storage, migrations.slice(0, baseline.releasedVersion))
    const before = new Map<string, number>()
    if (baseline.releasedVersion > 0) {
      storage.tx((db) => db.exec(readFileSync(seedFile, 'utf8')))
      for (const { name } of tables(storage)) {
        before.set(name, storage.read((db) => db.prepare(`SELECT count(*) FROM "${name}"`).pluck().get()) as number)
      }
    }

    applyMigrations(storage, migrations)
    expect(() => storage.check()).not.toThrow()
    for (const [name, count] of before) {
      if (name === 'schema_migration') continue
      expect(storage.read((db) => db.prepare(`SELECT count(*) FROM "${name}"`).pluck().get())).toBe(count)
    }
    // The previous release must still be able to write the rows it knows.
    if (baseline.releasedVersion > 0)
      expect(() => storage.tx((db) => db.exec(readFileSync(seedFile, 'utf8')))).toThrow(/UNIQUE|PRIMARY/)
  })

  it('migration 0011 keeps every backup_run row and accepts offsite and check', () => {
    const migrations = readMigrations()
    const before11 = migrations.filter((migration) => migration.version < 11)
    const migration11 = migrations.filter((migration) => migration.version === 11)
    expect(migration11).toHaveLength(1)

    const storage = tmpStorage({ migrate: false })
    applyMigrations(storage, before11)
    storage.tx((db) => {
      db.prepare(
        "INSERT INTO backup_run (id, reason, state, file, bytes, detail, started_at, ended_at) VALUES (1, 'timer', 'verified', 'aira-1.db', 1024, null, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z')"
      ).run()
      db.prepare(
        "INSERT INTO backup_run (id, reason, state, file, bytes, detail, started_at, ended_at) VALUES (2, 'manual', 'failed', 'aira-2.db', null, 'disk fault', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:01.000Z')"
      ).run()
    })

    expect(applyMigrations(storage, [...before11, ...migration11])).toEqual([11])
    expect(() => storage.check()).not.toThrow()

    const preserved = storage.read((db) =>
      db.prepare('SELECT id, reason, state, file, bytes, detail FROM backup_run ORDER BY id').all()
    )
    expect(preserved).toEqual([
      { id: 1, reason: 'timer', state: 'verified', file: 'aira-1.db', bytes: 1024, detail: null },
      { id: 2, reason: 'manual', state: 'failed', file: 'aira-2.db', bytes: null, detail: 'disk fault' }
    ])

    storage.tx((db) => {
      db.prepare(
        "INSERT INTO backup_run (reason, state, file, started_at, ended_at) VALUES ('offsite', 'ok', 'aira-1.db', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:02.000Z')"
      ).run()
      db.prepare(
        "INSERT INTO backup_run (reason, state, file, started_at, ended_at) VALUES ('check', 'ok', '', '2026-01-03T01:00:00.000Z', '2026-01-03T01:00:05.000Z')"
      ).run()
    })
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM backup_run').pluck().get())).toBe(4)
  })

  it('adds link types and the notice turn to populated rows, and lets retention delete that turn', () => {
    const storage = tmpStorage({ migrate: false })
    const migrations = readMigrations()
    applyMigrations(
      storage,
      migrations.filter((m) => m.version <= 31)
    )
    storage.tx((db) =>
      db.exec(`INSERT INTO turn (turn_id, chat_id, sender_id, kind, state, stage, received_at, ended_at)
        VALUES ('old-turn','fixture-chat','fixture-member','reply','delivered','done','2026-01-01','2026-01-01');
        INSERT INTO job_run (id, kind, job_id, chat_id, started_at, ended_at, outcome)
        VALUES (5,'autofetch',NULL,'fixture-chat','2026-01-01','2026-01-01','nothing');
        INSERT INTO social_lookup (job_run_id, ordinal, started_at, elapsed_ms, platform, input_form, outcome,
          attempts, eligible_files, downloaded_files)
        VALUES (5,0,'2026-01-01',2,'facebook','direct','failed','[]',0,0);
        INSERT INTO social_turn_lookup (turn_id, ordinal, started_at, elapsed_ms, platform, input_form, outcome,
          attempts)
        VALUES ('old-turn',0,'2026-01-01',2,'facebook','direct','failed','[]');`)
    )
    expect(applyMigrations(storage, migrations)[0]).toBe(32)
    expect(
      storage.read((db) =>
        db
          .prepare(
            `SELECT link_type FROM social_lookup UNION ALL SELECT link_type FROM social_turn_lookup
             UNION ALL SELECT turn_id FROM job_run`
          )
          .pluck()
          .all()
      )
    ).toEqual([null, null, null])

    // A recent job row points to a turn that retention is about to delete.
    storage.tx((db) => db.exec("UPDATE job_run SET turn_id = 'old-turn', started_at = '2026-03-01'"))
    pruneRecords(
      storage,
      { retentionDays: 30, diagnosticsHours: 72, windowDays: 7 },
      { now: () => new Date('2026-03-02T00:00:00Z') }
    )
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM turn').pluck().get())).toBe(0)
    expect(storage.read((db) => db.prepare('SELECT turn_id FROM job_run WHERE id = 5').all())).toEqual([
      { turn_id: null }
    ])
    expect(storage.read((db) => db.prepare('PRAGMA foreign_key_check').all())).toEqual([])
    storage.check()
  })

  it('upgrades the schema with 0012_think by applying exactly 0013_feedback', () => {
    const storage = tmpStorage({ migrate: false })
    const migrations = readMigrations().filter((migration) => migration.version <= 13)
    const previous = applyMigrations(
      storage,
      migrations.filter((migration) => migration.version < 13)
    )
    expect(previous.at(-1)).toBe(12)
    expect(applyMigrations(storage, migrations)).toEqual([13])
    expect(tables(storage).map((table) => table.name)).toEqual(
      expect.arrayContaining(['feedback_report', 'feedback_cursor'])
    )
    expect(() => storage.check()).not.toThrow()
  })
})
