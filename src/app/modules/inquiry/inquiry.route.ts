import { Router } from 'express';
import { InquiryController } from './inquiry.controller';
import auth from '../../middlewares/auth';
import optionalAuth from '../../middlewares/optionalAuth';
import { Role } from '@prisma/client';
import { LIMITS, limitSubmissions } from '../../utils/rateLimit';

const router = Router();

router.post('/', limitSubmissions('inquiry', LIMITS.inquiry), optionalAuth, InquiryController.CreateInquiry);
router.get('/', auth(Role.ADMIN), InquiryController.GetAllInquiries);
router.get('/my', auth(), InquiryController.GetMyInquiries);
router.get('/:id', auth(), InquiryController.GetInquiryById);
router.patch('/:id/status', auth(Role.ADMIN), InquiryController.UpdateInquiryStatus);

export const inquiryRouter = router;
