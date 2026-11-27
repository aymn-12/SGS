import express from 'express';
import { getSettings, updateSettings } from '../controllers/settingController.js';
import { protect, authorize } from '../middlewares/auth.js';
import { cacheMiddleware } from '../middlewares/cache.js';

const router = express.Router();

router.use(protect);

router
  .route('/')
  .get(cacheMiddleware('settings', 600), getSettings)
  .put(authorize('SUPER_ADMIN', 'ADMIN', 'COORDINATOR'), updateSettings);

export default router;
