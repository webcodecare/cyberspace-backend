import { Request, Response } from 'express';
import catchAsync from '../../utils/catchAsync';
import { InquiryService } from './inquiry.service';
import sendResponse from '../../utils/sendResponse';
import httpStatus from 'http-status';
import { InquiryStatus } from '@prisma/client';
import AppError from '../../errors/AppError';

/** Ids are positive 32-bit integers; anything else cannot name an inquiry. */
const parseId = (raw: unknown): number => {
  const id = typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
  if (!(id <= 2147483647)) throw new AppError(httpStatus.NOT_FOUND, 'Inquiry not found');
  return id;
};

const CreateInquiry = catchAsync(async (req: Request, res: Response) => {
  const submittedById = req.user?.id;
  const result = await InquiryService.CreateInquiry({ ...req.body, submittedById }, req.user);
  sendResponse(res, { success: true, statusCode: httpStatus.CREATED, message: 'Inquiry submitted', data: result });
});

const GetAllInquiries = catchAsync(async (_req: Request, res: Response) => {
  const result = await InquiryService.GetAllInquiries();
  sendResponse(res, { success: true, statusCode: httpStatus.OK, message: 'Inquiries retrieved', data: result });
});

const GetMyInquiries = catchAsync(async (req: Request, res: Response) => {
  const result = await InquiryService.GetInquiriesByUser(req.user!);
  sendResponse(res, { success: true, statusCode: httpStatus.OK, message: 'Inquiries retrieved', data: result });
});

const GetInquiryById = catchAsync(async (req: Request, res: Response) => {
  const result = await InquiryService.GetInquiryById(parseId(req.params.id), req.user!);
  sendResponse(res, { success: true, statusCode: httpStatus.OK, message: 'Inquiry retrieved', data: result });
});

const UpdateInquiryStatus = catchAsync(async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  const { status } = req.body as { status: InquiryStatus };
  const result = await InquiryService.UpdateInquiryStatus(id, status);
  sendResponse(res, { success: true, statusCode: httpStatus.OK, message: 'Status updated', data: result });
});

export const InquiryController = {
  CreateInquiry,
  GetAllInquiries,
  GetMyInquiries,
  GetInquiryById,
  UpdateInquiryStatus,
};
