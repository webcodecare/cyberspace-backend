import { Router } from 'express';
import { ProductController } from './product.controller';
import auth from '../../middlewares/auth';
import { Role } from '@prisma/client';

const router = Router();

router.get('/', ProductController.GetAllProducts);
// Must stay above '/:id'.
router.get('/shop', ProductController.SearchShopProducts);
router.get('/featured', auth(Role.ADMIN), ProductController.GetFeaturedProductIds);
router.get('/admin', auth(Role.ADMIN), ProductController.GetAdminProducts);
router.get('/:id', ProductController.GetProductById);
router.post('/', auth(Role.ADMIN), ProductController.CreateProduct);
router.patch('/:id', auth(Role.ADMIN), ProductController.UpdateProduct);
router.put('/:id/featured', auth(Role.ADMIN), ProductController.SetProductFeatured);
router.delete('/:id', auth(Role.ADMIN), ProductController.DeleteProduct);

export const productRouter = router;
