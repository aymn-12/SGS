import { redis } from '../config/redis.js';
import { clearCache } from '../middlewares/cache.js';
import crypto from 'crypto';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SOLVER_DIR = path.resolve(__dirname, '../../solver');

/**
 * تشغيل محرك الجدولة مباشرة في الخلفية عند توقف Redis أو عدم تشغيل worker.py،
 * مع مسح الكاش وبث النتيجة لحظياً عبر Socket.io.
 */
const runDirectSolverFallback = ({ taskId, timetableId, department, semester, io }) => {
  const pythonCmd = process.platform === 'win32' ? 'py' : 'python3';
  const scriptPath = path.join(SOLVER_DIR, 'run_once.py');

  console.log(`[DirectSolver] Executing solver directly for Dept "${department}" (${taskId})`);

  const child = spawn(pythonCmd, [scriptPath, timetableId, department, semester], {
    cwd: SOLVER_DIR,
    env: process.env,
  });

  let stdout = '';
  let stderr = '';

  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf-8');
  });

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf-8');
  });

  child.on('close', async (code) => {
    await clearCache('timetables').catch(() => {});
    let payload = {
      taskId,
      timetableId,
      status: 'FAILED',
      message: 'تعذر إتمام عملية الجدولة الآلية، يرجى التحقق من البيانات والمحاولة مجدداً',
      slotsCount: 0,
    };

    try {
      const lines = stdout
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      const lastLine = lines[lines.length - 1];
      if (lastLine) {
        const parsed = JSON.parse(lastLine);
        payload = { taskId, ...parsed };
      } else if (code !== 0 && stderr) {
        console.error('[DirectSolver Error]:', stderr);
      }
    } catch (parseErr) {
      console.error('[DirectSolver Parse Error]:', parseErr.message, stdout, stderr);
    }

    console.log(`[DirectSolver] Finished task ${taskId} with status ${payload.status}`);
    if (io) {
      io.emit('timetable_generation_completed', payload);
    }
  });

  child.on('error', (err) => {
    console.error('[DirectSolver Spawn Error]:', err.message);
    if (io) {
      io.emit('timetable_generation_completed', {
        taskId,
        timetableId,
        status: 'FAILED',
        message: 'تعذر تشغيل محرك الجدولة على الخادم',
        slotsCount: 0,
      });
    }
  });
};

/**
 * إرسال مهمة التوليد الآلي عبر طابور Redis عند جاهزيته ووجود العامل،
 * أو التنفيذ المباشر في الخلفية لضمان عدم توقف الخدمة أبداً.
 */
export const dispatchSolverTask = async ({ timetableId, department, semester, academicYear, io }) => {
  const taskId = crypto.randomUUID();
  const queueName = process.env.SOLVER_QUEUE_NAME || 'timetable_solver_tasks';

  const payload = {
    taskId,
    timetableId,
    department,
    semester,
    academicYear,
    createdAt: new Date().toISOString(),
  };

  try {
    if (redis.status === 'ready') {
      const workerAlive = await redis.get('solver_worker_alive').catch(() => null);
      if (workerAlive) {
        await redis.lpush(queueName, JSON.stringify(payload));
        console.log(`[QueueService] Task ${taskId} dispatched to Redis queue "${queueName}"`);
        return { success: true, taskId, mode: 'REDIS_WORKER' };
      }
    }
  } catch (error) {
    console.warn(`[QueueService] Redis queue unavailable, switching to direct execution: ${error.message}`);
  }

  runDirectSolverFallback({ taskId, timetableId, department, semester, io });
  return { success: true, taskId, mode: 'DIRECT_SOLVER' };
};
