import {
  adminQuery,
  editProduct,
  newProduct,
  publicQuery,
} from '../../src/modules/products/product.validation';

const minimum = { name: ' Mug ', sku: ' mug-1 ', priceMinor: 1 };

test('minimal products have normalized identifiers, nullable labels and INR pricing', () => {
  expect(newProduct.parse(minimum)).toEqual({
    name: 'Mug',
    sku: 'MUG-1',
    priceMinor: 1,
    description: null,
    category: null,
    brand: null,
    currency: 'INR',
    images: [],
  });
  expect(newProduct.parse({ ...minimum, priceMinor: 2147483647 }).priceMinor).toBe(2147483647);
});

test.each([0, -1, 0.1, 2147483648, Number.MAX_SAFE_INTEGER + 1, '500', null])(
  'create and edit reject invalid paise %p',
  (priceMinor) => {
    expect(newProduct.safeParse({ ...minimum, priceMinor }).success).toBe(false);
    expect(editProduct.safeParse({ priceMinor }).success).toBe(false);
  },
);

test('both write schemas bound text and accept distinct HTTPS URLs only', () => {
  for (const fields of [
    { name: '  ' },
    { name: 'x'.repeat(121) },
    { description: {} },
    { description: 'x'.repeat(4001) },
    { category: ' ' },
    { brand: 'x'.repeat(81) },
    { images: 'https://example.org' },
    { images: ['http://example.org'] },
    { images: ['data:image/png;base64,eA=='] },
    { images: ['https://user:password@example.org'] },
    { images: ['https:///bad'] },
    { images: ['https://EXAMPLE.org', 'https://example.org/'] },
    { images: Array.from({ length: 9 }, (_, i) => 'https://example.org/' + i) },
  ]) {
    expect(newProduct.safeParse({ ...minimum, ...fields }).success).toBe(false);
    expect(editProduct.safeParse(fields).success).toBe(false);
  }
});

test('SKU permits only ASCII letters, hyphens and digits within the documented length', () => {
  for (const sku of [undefined, '', ' ', 'abc/xyz', 'a_b', 'a'.repeat(41), 'ß']) {
    expect(newProduct.safeParse({ ...minimum, sku }).success).toBe(false);
  }
});

test('public filters are strict, scalar and bounded, and cannot request admin visibility', () => {
  expect(adminQuery.parse({}).status).toBe('ALL');
  expect(publicQuery.parse({ limit: '100', page: '1000' })).toEqual({
    limit: 100,
    page: 1000,
    sortBy: 'name',
    sortOrder: 'asc',
  });
  for (const query of [
    { page: '-1' },
    { page: '1.5' },
    { page: '0' },
    { page: '1001' },
    { limit: '101' },
    { limit: '0' },
    { limit: '1e1' },
    { minPrice: '-1' },
    { maxPrice: '2147483648' },
    { minPrice: '2', maxPrice: '1' },
    { sortBy: 'constructor' },
    { sortOrder: 'ASC' },
    { category: { $ne: null } },
    { brand: ['a', 'b'] },
    { search: ' ' },
    { search: 'x'.repeat(121) },
    { q: 'a', search: 'b' },
    { status: 'ALL' },
    { available: 'true' },
  ]) {
    expect(publicQuery.safeParse(query).success).toBe(false);
  }
});
