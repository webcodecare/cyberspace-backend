import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import AuthValidation from './auth.validation';
import AuthController from './auth.controller';
import auth from '../../middlewares/auth';
import { LIMITS, limitSubmissions } from '../../utils/rateLimit';

const router = express.Router();

router.post(
  '/login',
  validateRequest(AuthValidation.LoginSchema),
  AuthController.Login,
);
//demo
router.post(
  '/register',
  validateRequest(AuthValidation.RegisterSchema),
  limitSubmissions('register', LIMITS.register),
  AuthController.Register,
);

router.patch(
  '/change-password',
  auth(),
  validateRequest(AuthValidation.ChangePasswordSchema),
  AuthController.ChangePassword,
);

export const AuthRoutes = router;
