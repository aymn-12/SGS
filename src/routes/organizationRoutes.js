import express from 'express';
import {
  getOrganizations,
  createOrganization,
  updateOrganization,
  deleteOrganization,
} from '../controllers/organizationController.js';
import { protect, authorize } from '../middlewares/auth.js';
import { cacheMiddleware } from '../middlewares/cache.js';

const router = express.Router();

router.use(protect);

router
  .route('/')
  .get(authorize('SUPER_ADMIN', 'ADMIN'), cacheMiddleware('organizations', 300), getOrganizations)
  .post(authorize('SUPER_ADMIN'), createOrganization);

router
  .route('/:id')
  .put(authorize('SUPER_ADMIN'), updateOrganization)
  .delete(authorize('SUPER_ADMIN'), deleteOrganization);

export default router;
