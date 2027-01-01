import { canReserve, effectiveStatus } from '../../src/modules/flash-sales/flash-sale.policy';
const window = { startsAt: new Date(1000), endsAt: new Date(2000), cancelledAt: null };
test.each([
  [999, 'SCHEDULED'],
  [1000, 'ACTIVE'],
  [1999, 'ACTIVE'],
  [2000, 'ENDED'],
] as const)('effective status at %i ms is %s', (ms, state) => {
  const at = new Date(ms);
  expect(effectiveStatus(window, at)).toBe(state);
  expect(canReserve(window, 1, at)).toBe(state === 'ACTIVE');
  expect(canReserve(window, 0, at)).toBe(false);
  const cancelled = { ...window, cancelledAt: new Date(0) };
  expect(effectiveStatus(cancelled, at)).toBe('CANCELLED');
  expect(canReserve(cancelled, 1, at)).toBe(false);
});
