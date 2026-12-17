import httpStatus from 'http-status';
import { CookieOptions, Response } from 'express';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import AuthService from './auth.services';
import { beginLogin, consume, reset } from '../../utils/rateLimit';

/** One definition for every endpoint that issues the refresh token. */
const refreshCookieOptions = (): CookieOptions => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict',
  path: '/',
  maxAge: 7 * 24 * 60 * 60 * 1000,
});

const setRefreshCookie = (res: Response, token: string) => {
  res.cookie('REFRESH_TOKEN', token, refreshCookieOptions());
  res.setHeader('Cache-Control', 'no-store');
};

const Login = catchAsync(async (req, res) => {
  const succeeded = await beginLogin(req, res, req.body.email);
  const { access_token, refresh_token } = await AuthService.Login(req.body);
  await succeeded();

  setRefreshCookie(res, refresh_token);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Login successful',
    data: {
      access_token,
    },
  });
});

const Register = catchAsync(async (req, res) => {
  const { access_token, refresh_token } = await AuthService.Register(req.body);

  setRefreshCookie(res, refresh_token);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.CREATED,
    message: 'User registered successfully',
    data: {
      access_token,
    },
  });
});

const ChangePassword = catchAsync(async (req, res) => {
  // A stolen session must not become a way to guess the current password.
  const key = `change-password:${req.user.id}`;
  await consume(res, 'Too many failed attempts. Please try again later.', [
    { key, max: 5, windowMs: 15 * 60_000 },
  ]);
  const { access_token, refresh_token } = await AuthService.ChangePassword(req.body, req.user);
  await reset(key);

  // Every older token is now invalid, including the caller's. These keep the caller signed in.
  setRefreshCookie(res, refresh_token);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Password changed successfully',
    data: {
      access_token,
    },
  });
});

const AuthController = {
  Login,
  Register,
  ChangePassword,
};

export default AuthController;
