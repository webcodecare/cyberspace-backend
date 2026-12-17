import { Router } from 'express';
import { CategoryController } from './category.controller';
import auth from '../../middlewares/auth';
import optionalAuth from '../../middlewares/optionalAuth';
import { Role } from '@prisma/client';

const router = Router();

// Admins get all categories, everyone else only those that are active along with all their ancestors.
router.get('/', optionalAuth, CategoryController.GetAllCategories);
router.get('/:id', optionalAuth, CategoryController.GetCategoryById);
router.post('/', auth(Role.ADMIN), CategoryController.CreateCategory);
router.patch('/:id', auth(Role.ADMIN), CategoryController.UpdateCategory);
router.delete('/:id', auth(Role.ADMIN), CategoryController.DeleteCategory);

export const categoryRouter = router;
