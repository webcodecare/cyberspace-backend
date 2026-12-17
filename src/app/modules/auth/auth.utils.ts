import jwt from 'jsonwebtoken';

const CreateToken = (
  jwtPayload: { id: number; email: string; name?: string | null; role: string; tv: number },
  secret: string,
  expiresIn: string,
) => {
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
  return jwt.sign(jwtPayload, secret, { expiresIn });
};

const VerifyToken = (token: string, secret: string) => {
  return jwt.verify(token, secret);
};

const AuthUtils = { CreateToken, VerifyToken };

export default AuthUtils;
