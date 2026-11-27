import express from 'express';
import {
  getCourses,
  createCourse,
  updateCourse,
  deleteCourse,
} from '../controllers/courseController.js';
import { protect, authorize } from '../middlewares/auth.js';
import { cacheMiddleware } from '../middlewares/cache.js';

const router = express.Router();

router.use(protect);

router
  .route('/')
  .get(cacheMiddleware('courses', 600), getCourses)
  .post(authorize('SUPER_ADMIN', 'ADMIN', 'COORDINATOR'), createCourse);

router
  .route('/:id')
  .put(authorize('SUPER_ADMIN', 'ADMIN', 'COORDINATOR'), updateCourse)
  .delete(authorize('SUPER_ADMIN', 'ADMIN', 'COORDINATOR'), deleteCourse);

export default router;
