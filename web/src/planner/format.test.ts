import { expect, test } from 'vitest'
import { formatTimer } from './format'

test.each([
  { seconds: 0, clock: '0:00' },
  { seconds: 59, clock: '0:59' },
  { seconds: 60, clock: '1:00' },
  { seconds: 3599, clock: '59:59' },
  { seconds: 3600, clock: '1:00:00' },
  { seconds: 3601, clock: '1:00:01' },
  { seconds: 3630, clock: '1:00:30' },
  { seconds: 3661, clock: '1:01:01' },
  { seconds: 86400, clock: '24:00:00' },
])('formats $seconds timer seconds as $clock', ({ seconds, clock }) => {
  expect(formatTimer(seconds)).toBe(clock)
})
