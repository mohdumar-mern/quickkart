import { Router, type Request, type RequestHandler } from 'express';
import { AppError } from '../../common/errors/app-error';
import { authenticate, authorize, principal } from '../../common/middleware/authenticate';
import type { Auth } from '../auth/auth.service';
import type { Products } from './product.service';
import {
  adminQuery,
  editProduct,
  empty,
  newProduct,
  productId,
  publicQuery,
} from './product.validation';

function requireEmptyBody(req: Request) {
  if (
    req.body === undefined &&
    (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)
  ) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Unexpected request body.');
  }
  empty.optional().parse(req.body);
}

export function productRoutes(auth: Auth, products: Products) {
  const router = Router();
  const admin = [authenticate(auth), authorize('ADMIN')];

  router.get('/products', async (req, res) => {
    requireEmptyBody(req);
    const page = await products.listPublic(publicQuery.parse(req.query));
    res.json({ ...page, requestId: req.id });
  });
  router.get('/products/:id', async (req, res) => {
    requireEmptyBody(req);
    empty.parse(req.query);
    const data = await products.detail(productId.parse(req.params.id));
    res.json({ data, requestId: req.id });
  });
  router.get('/admin/products', ...admin, async (req, res) => {
    requireEmptyBody(req);
    const page = await products.listAdmin(adminQuery.parse(req.query));
    res.json({ ...page, requestId: req.id });
  });
  router.post(['/admin/products', '/products'], ...admin, async (req, res) => {
    empty.parse(req.query);
    const data = await products.create(newProduct.parse(req.body), principal(req).id);
    req.log.info(
      { operation: 'createProduct', productId: data.id, adminId: data.createdBy },
      'Product created',
    );
    res.status(201).json({ data, requestId: req.id });
  });
  router.patch(['/admin/products/:id', '/products/:id'], ...admin, async (req, res) => {
    empty.parse(req.query);
    const data = await products.update(
      productId.parse(req.params.id),
      editProduct.parse(req.body),
      principal(req).id,
    );
    req.log.info(
      { operation: 'updateProduct', productId: data.id, adminId: data.updatedBy },
      'Product updated',
    );
    res.json({ data, requestId: req.id });
  });

  function transition(status: 'ACTIVE' | 'ARCHIVED'): RequestHandler {
    return async (req, res) => {
      empty.parse(req.query);
      requireEmptyBody(req);
      const adminId = principal(req).id;
      const data = await products.transition(productId.parse(req.params.id), status, adminId);
      req.log.info(
        { operation: 'setProductStatus', productId: data.id, status, adminId },
        'Product status confirmed',
      );
      res.json({ data, requestId: req.id });
    };
  }
  router.delete('/admin/products/:id', ...admin, transition('ARCHIVED'));
  router.post('/products/:id/archive', ...admin, transition('ARCHIVED'));
  router.patch('/admin/products/:id/restore', ...admin, transition('ACTIVE'));
  return router;
}
