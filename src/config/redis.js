import Redis from 'ioredis';

let lastPublisherWarn = 0;
let lastSubscriberWarn = 0;

const redisConfig = {
  host: process.env.REDIS_HOST || '127.0.0.1',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
  password: process.env.REDIS_PASSWORD || undefined,
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  retryStrategy(times) {
    // محاولة إعادة اتصال لطيفة تتباطأ تدريجياً (حتى 15 ثانية) حتى يستعيد النظام الاتصال تلقائياً عند تشغيل Redis لاحقاً
    return Math.min(times * 2000, 15000);
  },
};

export const redis = new Redis(redisConfig);
export const redisSubscriber = new Redis(redisConfig);

redis.on('connect', () => {
  console.log('[Redis] Publisher connected successfully');
});

redis.on('error', (err) => {
  const now = Date.now();
  if (now - lastPublisherWarn > 30000) {
    lastPublisherWarn = now;
    console.warn(`[Redis] Publisher warning: ${err.message}`);
  }
});

redisSubscriber.on('connect', () => {
  console.log('[Redis] Subscriber connected successfully');
});

redisSubscriber.on('error', (err) => {
  const now = Date.now();
  if (now - lastSubscriberWarn > 30000) {
    lastSubscriberWarn = now;
    console.warn(`[Redis] Subscriber warning: ${err.message}`);
  }
});

export const connectRedis = async (io) => {
  try {
    await redis.connect();
    await redisSubscriber.connect();

    // Subscribe to timetable completion notifications from Python Solver
    await redisSubscriber.subscribe('timetable_channel');

    redisSubscriber.on('message', async (channel, message) => {
      if (channel === 'timetable_channel') {
        try {
          const data = JSON.parse(message);
          console.log(`[Redis Pub/Sub] Received completion for timetable ${data.timetableId}`);

          if (redis.status === 'ready') {
            const keys = await redis.keys('cache:timetables:*');
            if (keys.length > 0) {
              await redis.del(...keys);
            }
          }

          if (io) {
            io.emit('timetable_generation_completed', data);
          }
        } catch (e) {
          console.error('[Redis Pub/Sub] Error parsing solver message:', e.message);
        }
      }
    });
  } catch (error) {
    console.warn(`[Redis] Initial connect attempt skipped or failed: ${error.message}`);
  }
};
