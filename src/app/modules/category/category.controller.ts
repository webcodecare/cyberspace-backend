import catchAsync from '../../utils/catchAsync';
import { CategoryService } from './category.service';
import sendResponse from '../../utils/sendResponse';
import httpStatus from 'http-status';
import { createCategorySchema, updateCategorySchema } from './category.validation';

const GetAllCategories = catchAsync(async (req, res) => {
  const result = req.user?.role === 'ADMIN' ? await CategoryService.GetAllCategories() : await CategoryService.GetPublicCategories();
  sendResponse(res, { success: true, statusCode: httpStatus.OK, message: 'Categories retrieved', data: result });
});

const GetCategoryById = catchAsync(async (req, res) => {
  const id = Number(req.params.id);
  const result = req.user?.role === 'ADMIN' ? await CategoryService.GetCategoryById(id) : await CategoryService.GetPublicCategoryById(id);
  sendResponse(res, { success: true, statusCode: httpStatus.OK, message: 'Category retrieved', data: result });
});

const CreateCategory = catchAsync(async (req, res) => {
  const result = await CategoryService.CreateCategory(createCategorySchema.parse(req.body));
  sendResponse(res, { success: true, statusCode: httpStatus.CREATED, message: 'Category created', data: result });
});

const UpdateCategory = catchAsync(async (req, res) => {
  const result = await CategoryService.UpdateCategory(Number(req.params.id), updateCategorySchema.parse(req.body));
  sendResponse(res, { success: true, statusCode: httpStatus.OK, message: 'Category updated', data: result });
});

const DeleteCategory = catchAsync(async (req, res) => {
  await CategoryService.DeleteCategory(Number(req.params.id));
  sendResponse(res, { success: true, statusCode: httpStatus.OK, message: 'Category deleted' });
});

export const CategoryController = { GetAllCategories, GetCategoryById, CreateCategory, UpdateCategory, DeleteCategory };
