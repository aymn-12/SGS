import mongoose from 'mongoose';

const periodSubHourSchema = new mongoose.Schema(
  {
    label: { type: String, trim: true },
  },
  { _id: false }
);

const periodConfigSchema = new mongoose.Schema(
  {
    periodNumber: { type: Number, required: true },
    headerTime: { type: String, required: true, trim: true },
    startTime: { type: String, required: true, trim: true },
    endTime: { type: String, required: true, trim: true },
    isPaused: { type: Boolean, default: false },
    pauseReason: { type: String, default: '', trim: true },
    subHours: { type: [periodSubHourSchema], default: [] },
  },
  { _id: false }
);

const academicSettingSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: 'GLOBAL_ACADEMIC_SETTINGS',
      unique: true,
    },
    universityName: {
      type: String,
      default: 'الجامعة التقنية الوسطى',
      trim: true,
    },
    academicYear: {
      type: String,
      default: '2026-2027',
      trim: true,
    },
    defaultSemester: {
      type: String,
      default: 'Fall-2026',
      trim: true,
    },
    workingDays: {
      type: [Number],
      default: [0, 1, 2, 3, 4],
    },
    timeSlots: {
      type: [String],
      default: ['08:30-10:10', '10:20-12:00', '12:10-13:50'],
    },
    periods: {
      type: [periodConfigSchema],
      default: [
        {
          periodNumber: 1,
          headerTime: '08:30 - 10:10',
          startTime: '08:30',
          endTime: '10:10',
          isPaused: false,
          pauseReason: '',
          subHours: [
            { label: 'الساعة الأولى (8:30 - 9:20)' },
            { label: 'الساعة الثانية (9:20 - 10:10)' },
          ],
        },
        {
          periodNumber: 2,
          headerTime: '10:20 - 12:00',
          startTime: '10:20',
          endTime: '12:00',
          isPaused: false,
          pauseReason: '',
          subHours: [
            { label: 'الساعة الأولى (10:20 - 11:10)' },
            { label: 'الساعة الثانية (11:10 - 12:00)' },
          ],
        },
        {
          periodNumber: 3,
          headerTime: '12:10 - 13:50',
          startTime: '12:10',
          endTime: '13:50',
          isPaused: false,
          pauseReason: '',
          subHours: [
            { label: 'الساعة الأولى (12:10 - 1:00)' },
            { label: 'الساعة الثانية (1:00 - 1:50)' },
          ],
        },
      ],
    },
  },
  { timestamps: true }
);

export const AcademicSetting = mongoose.model('AcademicSetting', academicSettingSchema);
