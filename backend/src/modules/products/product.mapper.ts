import type { Product } from './product.model';

export interface PublicProduct {
  id: string;
  sku: string;
  name: string;
  slug: string;
  description: string | null;
  category: string | null;
  brand: string | null;
  priceMinor: number;
  currency: string;
  images: string[];
}

export interface AdminProduct extends PublicProduct {
  status: 'ACTIVE' | 'ARCHIVED';
  archivedAt: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export const publicFields = 'sku name slug description category brand priceMinor currency images';
export const adminFields =
  publicFields + ' status archivedAt createdBy updatedBy createdAt updatedAt';

export function publicProduct(product: Product): PublicProduct {
  const { _id, sku, name, slug, description, category, brand, priceMinor, currency, images } =
    product;
  return {
    id: _id.toHexString(),
    sku,
    name,
    slug,
    description: description ?? null,
    category: category ?? null,
    brand: brand ?? null,
    priceMinor,
    currency,
    images,
  };
}

export function adminProduct(product: Product): AdminProduct {
  return {
    ...publicProduct(product),
    status: product.status,
    archivedAt: product.archivedAt?.toISOString() ?? null,
    createdBy: product.createdBy.toHexString(),
    updatedBy: product.updatedBy.toHexString(),
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
  };
}
