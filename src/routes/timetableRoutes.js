import express from 'express';
import {
  generateTimetable,
  getTimetableReadiness,
  getTimetables,
  getTimetableById,
  validateSlotChange,
  addSlot,
  updateSlot,
  deleteSlot,
  publishTimetable,
  unpublishTimetable,
  deleteTimetable,
} from '../controllers/timetableController.js';
import { protect, authorize } from '../middlewares/auth.js';
import { cacheMiddleware } from '../middlewares/cache.js';

const router = express.Router();

router.use(protect);

router
  .route('/')
  .get(cacheMiddleware('timetables', 300), getTimetables)
  .post(authorize('COORDINATOR', 'ADMIN', 'SUPER_ADMIN'), generateTimetable);

router.get(
  '/readiness',
  authorize('COORDINATOR', 'ADMIN', 'SUPER_ADMIN'),
  getTimetableReadiness
);
router.post('/validate-slot', validateSlotChange);

router
  .route('/:id')
  .get(getTimetableById)
  .delete(authorize('COORDINATOR', 'ADMIN', 'SUPER_ADMIN'), deleteTimetable);

router.put('/:id/publish', authorize('COORDINATOR', 'ADMIN', 'SUPER_ADMIN'), publishTimetable);
router.put('/:id/unpublish', authorize('COORDINATOR', 'ADMIN', 'SUPER_ADMIN'), unpublishTimetable);
router.post('/:id/slots', authorize('COORDINATOR', 'ADMIN', 'SUPER_ADMIN'), addSlot);
router
  .route('/:id/slots/:slotId')
  .put(authorize('COORDINATOR', 'ADMIN', 'SUPER_ADMIN'), updateSlot)
  .delete(authorize('COORDINATOR', 'ADMIN', 'SUPER_ADMIN'), deleteSlot);

export default router;
