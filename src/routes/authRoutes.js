import express from 'express';
import { register, login, getMe, getUsers, updateUser } from '../controllers/authController.js';
import { protect, authorize } from '../middlewares/auth.js';

const router = express.Router();

router.post('/login', login);
router.post('/register', protect, authorize('SUPER_ADMIN', 'ADMIN', 'COORDINATOR'), register);
router.get('/me', protect, getMe);
router.get('/users', protect, authorize('SUPER_ADMIN', 'ADMIN'), getUsers);
router.put('/users/:id', protect, authorize('SUPER_ADMIN', 'ADMIN', 'COORDINATOR'), updateUser);

export default router;
