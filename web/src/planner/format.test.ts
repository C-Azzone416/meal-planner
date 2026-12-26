import { expect, test } from 'vitest'
import { formatAmount, formatDuration, formatQuantity, formatShortfall, formatTimer, joinList } from './format'

test('prints quarters as fractions without rounding small positive amounts to zero', () => {
  expect(formatQuantity(1.25)).toBe('1¼')
  expect(formatQuantity(0.5)).toBe('½')
  expect(formatQuantity(0.75)).toBe('¾')
  expect(formatQuantity(3)).toBe('3')
  expect(formatQuantity(2.456)).toBe('2.46')
  expect(formatQuantity(0.005)).toBe('0.01')
  expect(formatQuantity(0.004)).toBe('0.004')
  expect(formatQuantity(0.0000001)).toBe('0.0000001')
})

test('an unspecified amount has no label', () => {
  expect(formatAmount(null, 'lb')).toBe('')
})

test.each([
  { quantity: 2, unit: '', amount: '2', more: '2 more' },
  { quantity: 0.004, unit: 'g', amount: '0.004 g', more: '0.004 more g' },
  { quantity: 0.5, unit: 'bunch', amount: '½ bunch', more: '½ more bunch' },
  { quantity: 1.5, unit: 'bunch', amount: '1½ bunches', more: '1½ more bunches' },
  { quantity: 1, unit: 'small tub', amount: '1 small tub', more: '1 more small tub' },
  { quantity: 2, unit: 'small tub', amount: '2 small tubs', more: '2 more small tubs' },
  { quantity: 2, unit: 'can', amount: '2 cans', more: '2 more cans' },
  { quantity: 2, unit: 'Cup', amount: '2 Cups', more: '2 more Cups' },
  { quantity: 2, unit: 'lb', amount: '2 lb', more: '2 more lb' },
])('formats $quantity "$unit" in totals and shortfalls', ({ quantity, unit, amount, more }) => {
  expect(formatAmount(quantity, unit)).toBe(amount)
  expect(formatShortfall(quantity, unit)).toBe(more)
})

test('recipe durations use whole hours and omit a zero remainder', () => {
  expect(formatDuration(59)).toBe('59 min')
  expect(formatDuration(60)).toBe('1 hr')
  expect(formatDuration(119)).toBe('1 hr 59 min')
  expect(formatDuration(120)).toBe('2 hrs')
  expect(formatDuration(121)).toBe('2 hrs 1 min')
})

test('joins dinner names without an extra comma before the last one', () => {
  expect(joinList([])).toBe('')
  expect(joinList(['Mon'])).toBe('Mon')
  expect(joinList(['Mon', 'Wed'])).toBe('Mon and Wed')
  expect(joinList(['Mon', 'Wed', 'Thu'])).toBe('Mon, Wed and Thu')
})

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
