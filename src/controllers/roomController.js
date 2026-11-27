import { Room } from '../models/Room.js';
import { clearCache } from '../middlewares/cache.js';
import { emitEntityChange } from '../utils/realtime.js';
import { logAudit } from '../services/auditService.js';
import { getOrgFilter, resolveTargetOrgId, canAccessOrganization } from '../utils/tenantScope.js';

export const getRooms = async (req, res, next) => {
  try {
    const filter = { ...getOrgFilter(req) };
    const rooms = await Room.find(filter).sort({ roomNumber: 1 }).lean();
    res.status(200).json({ success: true, count: rooms.length, data: rooms });
  } catch (error) {
    next(error);
  }
};

const pickRoomFields = (body = {}) => {
  const allowed = {};
  for (const key of ['roomNumber', 'building', 'capacity', 'roomType', 'features', 'isAvailable']) {
    if (body[key] !== undefined) allowed[key] = body[key];
  }
  return allowed;
};

export const createRoom = async (req, res, next) => {
  try {
    const orgId = resolveTargetOrgId(req);
    const room = await Room.create({
      ...pickRoomFields(req.body),
      ...(orgId && { organization: orgId }),
    });
    await clearCache('rooms');
    emitEntityChange(req, { entity: 'rooms', action: 'created', data: room });
    await logAudit({
      req,
      action: 'ROOM_CREATED',
      entityType: 'Room',
      entityId: room._id,
      description: `تمت إضافة القاعة/المختبر: ${room.roomNumber} (${room.building})`,
      changes: { after: room },
    });
    res.status(201).json({ success: true, data: room, message: 'تم إضافة القاعة بنجاح' });
  } catch (error) {
    next(error);
  }
};

// @desc Bulk create sequential rooms (SaaS Quick Onboarding)
// @route POST /api/rooms/bulk
// @access Private (ADMIN)
export const createRoomsBulk = async (req, res, next) => {
  try {
    const prefix = String(req.body?.prefix || 'قاعة ').trim();
    const startNumber = Math.max(1, parseInt(req.body?.startNumber, 10) || 1);
    const count = Math.min(30, Math.max(1, parseInt(req.body?.count, 10) || 1));
    const building = String(req.body?.building || 'المبنى الرئيسي').trim();
    const capacity = Math.max(1, parseInt(req.body?.capacity, 10) || 40);
    const roomType = req.body?.roomType === 'LAB' ? 'LAB' : 'LECTURE_HALL';
    const features = Array.isArray(req.body?.features) ? req.body.features : [];

    const orgId = resolveTargetOrgId(req);
    const candidates = Array.from({ length: count }, (_, idx) => ({
      roomNumber: `${prefix ? `${prefix} ` : ''}${startNumber + idx}`.trim(),
      building,
      capacity,
      roomType,
      features,
      ...(orgId && { organization: orgId }),
      isAvailable: true,
    }));

    const existingNames = new Set(
      (
        await Room.find({
          ...(orgId && { organization: orgId }),
          roomNumber: { $in: candidates.map((c) => c.roomNumber) },
        })
          .select('roomNumber')
          .lean()
      ).map((r) => r.roomNumber)
    );
    const toInsert = candidates.filter((c) => !existingNames.has(c.roomNumber));

    if (toInsert.length === 0) {
      return res.status(409).json({
        success: false,
        message: 'جميع أرقام القاعات المطلوبة مسجلة مسبقاً',
      });
    }

    const inserted = await Room.insertMany(toInsert);
    await clearCache('rooms');
    for (const room of inserted) {
      emitEntityChange(req, { entity: 'rooms', action: 'created', data: room });
    }

    await logAudit({
      req,
      action: 'ROOM_CREATED',
      entityType: 'Room',
      entityId: inserted[0]._id,
      description: `تم إنشاء (${inserted.length}) قاعات دفعة واحدة في ${building}`,
      changes: { after: inserted.map((r) => r.roomNumber) },
    });

    res.status(201).json({
      success: true,
      count: inserted.length,
      data: inserted,
      message: `تمت إضافة ${inserted.length} قاعة بنجاح`,
    });
  } catch (error) {
    next(error);
  }
};

export const updateRoom = async (req, res, next) => {
  try {
    const before = await Room.findById(req.params.id).lean();
    if (!before) {
      return res.status(404).json({ success: false, message: 'القاعة غير موجودة' });
    }
    if (!canAccessOrganization(req, before.organization)) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لتعديل قاعة مؤسسة أخرى' });
    }

    const room = await Room.findByIdAndUpdate(
      req.params.id,
      { $set: pickRoomFields(req.body) },
      {
        returnDocument: 'after',
        runValidators: true,
      }
    ).lean();

    await clearCache('rooms');
    emitEntityChange(req, { entity: 'rooms', action: 'updated', data: room });
    await logAudit({
      req,
      action: 'ROOM_UPDATED',
      entityType: 'Room',
      entityId: room._id,
      description: `تم تحديث بيانات القاعة/المختبر: ${room.roomNumber}`,
      changes: { before, after: room },
    });
    res.status(200).json({ success: true, data: room, message: 'تم تعديل بيانات القاعة' });
  } catch (error) {
    next(error);
  }
};

export const deleteRoom = async (req, res, next) => {
  try {
    const existing = await Room.findById(req.params.id).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: 'القاعة غير موجودة' });
    }
    if (!canAccessOrganization(req, existing.organization)) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لحذف قاعة مؤسسة أخرى' });
    }
    const room = await Room.findByIdAndDelete(req.params.id).lean();

    await clearCache('rooms');
    emitEntityChange(req, { entity: 'rooms', action: 'deleted', id: req.params.id });
    await logAudit({
      req,
      action: 'ROOM_DELETED',
      entityType: 'Room',
      entityId: req.params.id,
      description: `تم حذف القاعة/المختبر: ${room.roomNumber}`,
      changes: { before: room },
    });
    res.status(200).json({ success: true, message: 'تم حذف القاعة بنجاح' });
  } catch (error) {
    next(error);
  }
};
