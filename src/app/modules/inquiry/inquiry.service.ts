import prisma from '../../utils/prisma';
import { InquiryStatus, Role, User } from '@prisma/client';
import AppError from '../../errors/AppError';
import httpStatus from 'http-status';
import { getVisibility, maskProduct } from '../setting/setting.visibility';

type Viewer = Pick<User, 'id' | 'role'> | undefined;

/** The product and bundle embedded in an inquiry follow the public price/stock settings unless an admin is asking. */
const forViewer = async <T extends { product: object | null; bundle: object | null }>(
  inquiries: T[],
  viewer: Viewer,
): Promise<T[]> => {
  if (viewer?.role === Role.ADMIN) return inquiries;
  const visibility = await getVisibility();
  return inquiries.map((i) => ({
    ...i,
    product: maskProduct(i.product, visibility),
    bundle: i.bundle && (visibility.showPrices ? i.bundle : { ...i.bundle, price: null }),
  }));
};

interface CreateInquiryData {
  productId?: string;
  bundleId?: number;
  name: string;
  phone: string;
  message?: string;
  submittedById?: number;
}

const bundleInclude = { translations: { select: { lang: true, title: true } } } as const;

const CreateInquiry = async (data: CreateInquiryData, viewer: Viewer) => {
  // An inquiry is about exactly one thing: a product or a solution bundle.
  const hasProduct = !!data.productId;
  const hasBundle = data.bundleId !== undefined && data.bundleId !== null;
  if (hasProduct === hasBundle) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Provide either productId or bundleId');
  }
  if (hasProduct) {
    const product = await prisma.product.findUnique({ where: { id: data.productId }, select: { isActive: true } });
    if (!product?.isActive) throw new AppError(httpStatus.NOT_FOUND, 'Product not found');
  } else {
    const bundleId = Number(data.bundleId);
    const bundle = await prisma.solutionBundle.findFirst({
      where: { id: bundleId, isActive: true, section: { isActive: true, category: { isActive: true } } },
    });
    if (!bundle) throw new AppError(httpStatus.NOT_FOUND, 'Solution bundle not found');
  }
  const created = await prisma.inquiry.create({
    data: {
      productId: hasProduct ? data.productId : null,
      bundleId: hasBundle ? Number(data.bundleId) : null,
      name: data.name,
      phone: data.phone,
      message: data.message,
      submittedById: data.submittedById,
      status: 'NEW',
    },
    include: {
      product: { include: { translations: true } },
      bundle: { include: bundleInclude },
    },
  });
  return (await forViewer([created], viewer))[0];
};

const GetAllInquiries = async () => {
  return prisma.inquiry.findMany({
    include: {
      product: { include: { translations: true } },
      bundle: { include: bundleInclude },
      submittedBy: { select: { id: true, name: true, email: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
};

const GetInquiriesByUser = async (viewer: NonNullable<Viewer>) => {
  const inquiries = await prisma.inquiry.findMany({
    where: { submittedById: viewer.id },
    include: {
      product: { include: { translations: true } },
      bundle: { include: bundleInclude },
    },
    orderBy: { createdAt: 'desc' },
  });
  return forViewer(inquiries, viewer);
};

/**
 * Admins may read any inquiry; everyone else only the ones they submitted. Ownership is part of the query,
 * so "not yours" and "does not exist" take the same path and produce the same 404.
 */
const GetInquiryById = async (id: number, viewer: NonNullable<Viewer>) => {
  const inquiry = await prisma.inquiry.findFirst({
    where: viewer.role === Role.ADMIN ? { id } : { id, submittedById: viewer.id },
    include: {
      product: { include: { translations: true } },
      bundle: { include: bundleInclude },
      submittedBy: { select: { id: true, name: true, email: true } },
    },
  });
  if (!inquiry) throw new AppError(httpStatus.NOT_FOUND, 'Inquiry not found');
  return (await forViewer([inquiry], viewer))[0];
};

const UpdateInquiryStatus = async (id: number, status: InquiryStatus) => {
  const inquiry = await prisma.inquiry.findUnique({ where: { id } });
  if (!inquiry) {
    throw new AppError(httpStatus.NOT_FOUND, 'Inquiry not found');
  }
  return prisma.inquiry.update({
    where: { id },
    data: { status },
    include: {
      product: { include: { translations: true } },
      bundle: { include: bundleInclude },
    },
  });
};

export const InquiryService = {
  CreateInquiry,
  GetAllInquiries,
  GetInquiriesByUser,
  GetInquiryById,
  UpdateInquiryStatus,
};
