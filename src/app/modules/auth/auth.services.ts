import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import prisma from '../../utils/prisma';
import bcrypt from 'bcrypt';
import AuthUtils from './auth.utils';
import config from '../../config';
import { User } from '@prisma/client';
import { ILogin, IRegister } from './auth.interface';

const issueTokens = (user: User) => {
  const jwtPayload = {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    tv: user.tokenVersion,
  };
  return {
    access_token: AuthUtils.CreateToken(
      jwtPayload,
      config.jwt_access_token_secret as string,
      config.jwt_access_token_expires_in as string,
    ),
    refresh_token: AuthUtils.CreateToken(
      jwtPayload,
      config.jwt_refresh_token_secret as string,
      config.jwt_refresh_token_expires_in as string,
    ),
  };
};

let dummyHash: Promise<string> | undefined;

const Login = async (payload: ILogin) => {
  const user = await prisma.user.findFirst({
    where: { email: payload.email },
  });

  // An unknown email costs one bcrypt comparison too, so response time does not reveal which emails exist.
  dummyHash ??= bcrypt.hash('not-a-real-password', Number(config.bcrypt_salt_rounds));
  const isPasswordMatched = await bcrypt.compare(payload.password, user?.password ?? (await dummyHash));

  if (!user || !isPasswordMatched) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid email or password');
  }

  // Only revealed to someone who already knows the password.
  if (!user.isActive) {
    throw new AppError(httpStatus.FORBIDDEN, 'Your account has been deactivated');
  }

  return issueTokens(user);
};

const Register = async (payload: IRegister) => {
  const isUserExists = await prisma.user.findFirst({
    where: { email: payload.email },
  });

  if (isUserExists) {
    throw new AppError(httpStatus.CONFLICT, 'User already exists');
  }

  const hashedPassword = await bcrypt.hash(
    payload.password,
    Number(config.bcrypt_salt_rounds),
  );

  const user = await prisma.user.create({
    data: {
      name: payload.name,
      email: payload.email,
      password: hashedPassword,
      role: 'SALES',
    },
  });

  return issueTokens(user);
};

const ChangePassword = async (
  payload: { old_password: string; new_password: string },
  user: User,
) => {
  const isUserValid = await prisma.user.findFirst({
    where: { id: user.id },
  });

  if (!isUserValid) {
    throw new AppError(httpStatus.NOT_FOUND, 'No user found');
  }

  const isPasswordMatched = await bcrypt.compare(
    payload.old_password,
    isUserValid.password,
  );

  if (!isPasswordMatched) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid password');
  }

  const hashedPassword = await bcrypt.hash(
    payload.new_password,
    Number(config.bcrypt_salt_rounds),
  );

  // Conditional on the version the caller authenticated with: of two concurrent changes, only one wins.
  const { count } = await prisma.user.updateMany({
    where: { id: user.id, tokenVersion: user.tokenVersion },
    data: { password: hashedPassword, tokenVersion: { increment: 1 } },
  });
  if (count !== 1) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Your session has expired. Please sign in again.');
  }

  return issueTokens({ ...isUserValid, tokenVersion: user.tokenVersion + 1 });
};

const AuthService = { Login, Register, ChangePassword };

export default AuthService;
