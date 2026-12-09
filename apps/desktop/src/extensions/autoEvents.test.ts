import { describe, expect, it } from 'vitest'
import { checkFindingsText } from './autoEvents'

describe('checkFindingsText', () => {
  it('keeps findings at or above the floor', () => {
    const text = checkFindingsText(
      [
        { severity: 'high', title: 'Secret committed', file: '.env', detail: 'Remove it' },
        { severity: 'low', title: 'Typo' },
        { severity: 'bogus', title: 'Ignored' },
        { title: 'No severity' },
      ],
      'medium',
    )
    expect(text).toBe('- [high] Secret committed (.env)\n  Remove it')
  })
  it('is empty when nothing blocks and says so for a malformed answer', () => {
    expect(checkFindingsText([], 'low')).toBe('')
    expect(checkFindingsText({ findings: [] }, 'low')).toMatch(/other than a list/)
  })
})
