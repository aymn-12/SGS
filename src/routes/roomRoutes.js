import express from 'express';
import {
  getRooms,
  createRoom,
  createRoomsBulk,
  updateRoom,
  deleteRoom,
} from '../controllers/roomController.js';
import { protect, authorize } from '../middlewares/auth.js';
import { cacheMiddleware } from '../middlewares/cache.js';

const router = express.Router();

router.use(protect);

router.post('/bulk', authorize('SUPER_ADMIN', 'ADMIN'), createRoomsBulk);

router
  .route('/')
  .get(cacheMiddleware('rooms', 600), getRooms)
  .post(authorize('SUPER_ADMIN', 'ADMIN'), createRoom);

router
  .route('/:id')
  .put(authorize('SUPER_ADMIN', 'ADMIN'), updateRoom)
  .delete(authorize('SUPER_ADMIN', 'ADMIN'), deleteRoom);

export default router;
