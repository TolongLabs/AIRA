import { describe, expect, it } from 'vitest'
import { updateTurnRecord } from '../../src/records/turn-record.js'
import { formatTurn, readTurn } from '../../src/records/turn-view.js'
import { resolveSetting, SettingError, setSetting } from '../../src/settings/settings.js'
import type { Storage } from '../../src/storage/database.js'
import { openTurn, receiveInbound } from '../../src/storage/turns.js'
import { tmpStorage } from '../support/tmp.js'

// Situational depth fields on the turn record and their settings (docs/trd/records.md#turn-record).

const chat = { chatId: 'chat-1', type: 'dm' as const }

function openTestTurn(storage: Storage, turnId: string): void {
  receiveInbound(storage, { chatId: chat.chatId, mid: `m-${turnId}`, senderId: 'sender-1' })
  openTurn(storage, { turnId, chatId: chat.chatId, senderId: 'sender-1', kind: 'reply', mids: [`m-${turnId}`] })
}

describe('turn depth record', () => {
  it('writes every depth field through updateTurnRecord and reads them back with their SQL types', () => {
    const storage = tmpStorage()
    openTestTurn(storage, 't-1')
    const written = storage.tx((db) =>
      updateTurnRecord(db, 't-1', {
        coverage: 'explanation',
        coverageSource: 'judge',
        coverageP: 0.92,
        judgeCoverage: 'explanation',
        reasoning: 'demanding',
        reasoningP: 0.88,
        effortRoute: 'deep',
        effortSource: 'judge',
        situation: 'read',
        situationalApplied: true,
        formatRequest: '{"list":"bullets"}',
        formatOutcome: 'met'
      })
    )
    expect(written).toBe(true)
    const row = storage.read((db) =>
      db
        .prepare(
          `SELECT coverage, typeof(coverage) AS coverage_type,
                  coverage_source, coverage_p, typeof(coverage_p) AS coverage_p_type,
                  judge_coverage, reasoning, reasoning_p, typeof(reasoning_p) AS reasoning_p_type,
                  effort_route, effort_source, situation,
                  situational_applied, typeof(situational_applied) AS situational_applied_type,
                  format_request, format_outcome
             FROM turn WHERE turn_id = 't-1'`
        )
        .get()
    ) as Record<string, unknown>
    expect(row).toEqual({
      coverage: 'explanation',
      coverage_type: 'text',
      coverage_source: 'judge',
      coverage_p: 0.92,
      coverage_p_type: 'real',
      judge_coverage: 'explanation',
      reasoning: 'demanding',
      reasoning_p: 0.88,
      reasoning_p_type: 'real',
      effort_route: 'deep',
      effort_source: 'judge',
      situation: 'read',
      situational_applied: 1,
      situational_applied_type: 'integer',
      format_request: '{"list":"bullets"}',
      format_outcome: 'met'
    })

    storage.tx((db) => updateTurnRecord(db, 't-1', { situationalApplied: false }))
    expect(
      storage.read((db) => db.prepare("SELECT situational_applied FROM turn WHERE turn_id = 't-1'").pluck().get())
    ).toBe(0)
  })

  it('shows one depth line next to the mood line, and none when no depth was recorded', () => {
    const storage = tmpStorage()
    openTestTurn(storage, 't-1')
    storage.tx((db) =>
      updateTurnRecord(db, 't-1', {
        mood: 'curious',
        moodSource: 'rules',
        coverage: 'explanation',
        coverageSource: 'judge',
        coverageP: 0.92,
        effortRoute: 'deep',
        effortSource: 'judge',
        situation: 'read',
        situationalApplied: true,
        formatOutcome: 'met'
      })
    )
    const db = storage.openReader()
    try {
      const view = readTurn(db, 't-1')
      if (!view) throw new Error('turn t-1 missing')
      const lines = formatTurn(view).split('\n')
      const moodIndex = lines.findIndex((line) => line.startsWith('mood='))
      expect(lines[moodIndex + 1]).toBe(
        'depth: coverage=explanation (judge, p=0.92) effort=deep (judge) situation=read applied=true format=met'
      )

      openTestTurn(storage, 't-2')
      const plain = readTurn(db, 't-2')
      if (!plain) throw new Error('turn t-2 missing')
      expect(formatTurn(plain)).not.toContain('depth:')
    } finally {
      db.close()
    }
  })
})

describe('depth settings', () => {
  it('replyLength accepts auto and still defaults to default', () => {
    const storage = tmpStorage()
    expect(resolveSetting(storage, chat, 'replyLength')).toEqual({ value: 'default', level: 'default' })
    setSetting(storage, { level: 'global', scope: '', key: 'replyLength', value: 'auto', actor: 'test' })
    expect(resolveSetting(storage, chat, 'replyLength')).toEqual({ value: 'auto', level: 'global' })
    expect(() =>
      setSetting(storage, { level: 'global', scope: '', key: 'replyLength', value: 'longer', actor: 'test' })
    ).toThrow(SettingError)
  })

  it('features.autoEffort defaults to false and accepts booleans', () => {
    const storage = tmpStorage()
    expect(resolveSetting(storage, chat, 'features.autoEffort')).toEqual({ value: false, level: 'default' })
    setSetting(storage, { level: 'global', scope: '', key: 'features.autoEffort', value: true, actor: 'test' })
    expect(resolveSetting(storage, chat, 'features.autoEffort')).toEqual({ value: true, level: 'global' })
    expect(() =>
      setSetting(storage, { level: 'global', scope: '', key: 'features.autoEffort', value: 'yes', actor: 'test' })
    ).toThrow(SettingError)
  })
})
