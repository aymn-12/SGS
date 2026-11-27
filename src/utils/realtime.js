/**
 * مساعد مركزي لبث التحديثات اللحظية (Real-time Socket.io) لجميع الـ CRUD
 * بحيث يحدّث المتصفح الكاش محلياً باللحظة دون إعادة تحميل كاملة.
 */
export const emitSocketEvent = (req, eventName, payload) => {
  const io = req?.app?.get('io');
  if (io) {
    io.emit(eventName, payload);
  }
};

export const emitEntityChange = (req, { entity, action, department, data, id }) => {
  emitSocketEvent(req, 'entity_changed', {
    entity,
    action,
    ...(department !== undefined && { department }),
    ...(data !== undefined && { data }),
    ...(id !== undefined && { id: String(id) }),
  });
};
