import express from 'express';
import { AuditLog } from '../models/AuditLog.js';
import { protect, authorize } from '../middlewares/auth.js';
import { getOrgFilter } from '../utils/tenantScope.js';

const router = express.Router();

router.use(protect);
router.use(authorize('SUPER_ADMIN', 'ADMIN'));

// @desc Get administrative audit logs
// @route GET /api/audit-logs
// @access Private (SUPER_ADMIN, ADMIN)
router.get('/', async (req, res, next) => {
  try {
    const { action, entityType, q } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const filter = { ...getOrgFilter(req) };
    if (action) filter.action = action;
    if (entityType) filter.entityType = entityType;
    if (q && String(q).trim()) {
      const escaped = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [{ userName: regex }, { description: regex }];
    }

    const skip = (page - 1) * limit;

    const logs = await AuditLog.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await AuditLog.countDocuments(filter);

    res.status(200).json({
      success: true,
      total,
      page,
      count: logs.length,
      data: logs,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
