import { delta } from '../../src/modules/inventory/inventory.service';
import {
  parseAdjustment,
  keySchema,
  history,
  listing,
  reservation,
} from '../../src/modules/inventory/inventory.validation';

test('stock directions normalize to the same signed contract across both routes', () => {
  const productId = 'abcdef1234567890abcdef12';
  const expected = { productId, units: -8, reason: 'Damaged' };
  expect(
    parseAdjustment(
      { type: 'STOCK_OUT', quantity: 8, reason: ' Damaged ' },
      productId.toUpperCase(),
    ),
  ).toEqual(expected);
  expect(parseAdjustment(expected)).toEqual(expected);
  for (const units of [0, -2147483648, 2147483648, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => parseAdjustment({ ...expected, units })).toThrow();
  }
  expect(() => parseAdjustment({ ...expected, reason: 'x'.repeat(201) })).toThrow();
  expect(() => parseAdjustment({ ...expected, saleId: null })).toThrow();
});

test('keys and list inputs enforce strict limits', () => {
  for (const key of ['x'.repeat(15), 'a'.repeat(129), ' '.repeat(20), 'bad/key/1234567890'])
    expect(keySchema.safeParse(key).success).toBe(false);
  expect(keySchema.parse('a'.repeat(128))).toHaveLength(128);
  expect(listing.parse({})).toMatchObject({ page: 1, limit: 20 });
  expect(history.safeParse({ from: '2027-02-30T00:00:00Z' }).success).toBe(false);
  expect(history.safeParse({ type: { $ne: 'ADJUST' } }).success).toBe(false);
});

test('sale-only movements conserve units and cannot omit the order identity', () => {
  for (const kind of ['RESERVE', 'CONFIRM', 'CANCEL', 'EXPIRE'] as const) {
    const move = delta(kind, 3);
    expect(move.available + move.reserved + move.sold).toBe(0);
  }
  const ids = { productId: 'a'.repeat(24), saleId: 'b'.repeat(24) };
  expect(reservation.safeParse({ ...ids, quantity: 1 }).success).toBe(false);
  expect(reservation.safeParse({ ...ids, quantity: 0, orderId: 'c'.repeat(24) }).success).toBe(
    false,
  );
});
