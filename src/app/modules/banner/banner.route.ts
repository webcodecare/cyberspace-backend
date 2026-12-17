import { Router } from 'express';
import { BannerController } from './banner.controller';
import auth from '../../middlewares/auth';
import optionalAuth from '../../middlewares/optionalAuth';
import { Role } from '@prisma/client';

const router = Router();

router.get('/', optionalAuth, BannerController.GetAllBanners); // admins get all, everyone else only active
router.get('/active', BannerController.GetActiveBanners); // public: returns only active
router.get('/:id', auth(Role.ADMIN), BannerController.GetBannerById);
router.post('/', auth(Role.ADMIN), BannerController.CreateBanner);
router.patch('/:id', auth(Role.ADMIN), BannerController.UpdateBanner);
router.delete('/:id', auth(Role.ADMIN), BannerController.DeleteBanner);

export const bannerRouter = router;
