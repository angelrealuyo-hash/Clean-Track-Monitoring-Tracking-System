// Phase F: a resident's pickup calendar follows their route's own days.
// Run with: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dayStatus } from '../src/data/calendarStatus.js'

test('calendar: route days when given, else the barangay-wide days', () => {
  const ctx = { today: '2026-12-17' }
  assert.equal(dayStatus('2026-12-15', ctx), null, 'Tuesday: not a barangay-wide day')
  assert.equal(dayStatus('2026-12-16', ctx).status, 'scheduled', 'Wednesday: barangay-wide day')
  const tuesdaysOnly = { ...ctx, collects: (iso) => iso === '2026-12-15' }
  assert.equal(dayStatus('2026-12-15', tuesdaysOnly).status, 'scheduled', "the route's own day")
  assert.equal(dayStatus('2026-12-16', tuesdaysOnly), null, 'not the route day')
  assert.equal(dayStatus('2026-12-15', { ...tuesdaysOnly, exceptions: [{ date: '2026-12-15', kind: 'suspended', reason: 'x' }] }).status, 'holiday', 'suspensions still apply')
})
