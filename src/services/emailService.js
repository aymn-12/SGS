import { BrevoClient } from '@getbrevo/brevo';

const getBrevoClient = () => {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey || apiKey === 'your_brevo_api_key_here') {
    return null;
  }
  return new BrevoClient({ apiKey });
};

/**
 * Base email sending function via Brevo Transactional Email API.
 */
export const sendEmail = async ({ to, toName, subject, htmlContent, textContent }) => {
  const senderName = process.env.BREVO_SENDER_NAME || 'ATS-System';
  const senderEmail = process.env.BREVO_SENDER_EMAIL || 'notifications@sgs-academic.edu';

  const client = getBrevoClient();

  if (!client) {
    console.log(`[Brevo Email - Mock Mode] Email would be sent to: ${to} (${toName})`);
    console.log(`  📧 Subject: ${subject}`);
    return { success: true, mocked: true, messageId: `mock_${Date.now()}` };
  }

  try {
    const response = await client.transactionalEmails.sendTransacEmail({
      sender: { name: senderName, email: senderEmail },
      to: [{ email: to, name: toName || to }],
      subject,
      htmlContent,
      ...(textContent && { textContent }),
    });

    console.log(`[Brevo Email] Successfully sent email to ${to} (MessageId: ${response?.messageId || 'OK'})`);
    return { success: true, messageId: response?.messageId };
  } catch (error) {
    console.error(`[Brevo Email Error] Failed to send email to ${to}: ${error.message}`);
    return { success: false, error: error.message, details: error.body };
  }
};

/**
 * Practical, mobile-friendly Lecture Rescheduled Notification Email.
 */
export const sendLectureRescheduledEmail = async ({
  doctorEmail,
  doctorName,
  departmentName = 'قسم علوم الحاسوب',
  courseCode = 'CS401',
  courseName,
  lectureType = 'نظري',
  stageName = 'المرحلة الرابعة (صباحي)',
  studentCount = 40,
  roomName,
  buildingName = 'المبنى الرئيسي',
  dayName,
  timeSlot,
  oldDayName = null,
  oldTimeSlot = null,
  oldRoomName = null,
  coordinatorName = 'مقررية القسم',
  portalUrl = process.env.CLIENT_URL || 'http://localhost:3000',
}) => {
  const refCode = `SGS-${Math.floor(1000 + Math.random() * 9000)}`;
  const subject = `تعديل موعد محاضرة: [${courseCode}] ${courseName} - ${dayName} (${timeSlot})`;

  const oldTextLine =
    oldDayName && oldTimeSlot
      ? `\nالموعد السابق (ملغى): ${oldDayName} | ${oldTimeSlot} | ${oldRoomName || ''}`
      : '';

  const oldHtmlLine =
    oldDayName && oldTimeSlot
      ? `<p style="margin: 12px 0; color: #b91c1c;"><strong>الموعد السابق (ملغى):</strong> <s>${oldDayName} — ${oldTimeSlot} (${oldRoomName || ''})</s></p>`
      : '';

  const textContent = `
سعادة ${doctorName} المحترم،
تحية طيبة،

تم تعديل موعد ومكان المحاضرة التالية بواسطة (${coordinatorName}):

- المادة: [${courseCode}] ${courseName} (${lectureType})
- المرحلة: ${stageName} (${studentCount} طالب)
- الموعد الجديد: يوم ${dayName} — الساعة ${timeSlot}
- القاعة الجديدة: ${roomName} (${buildingName})${oldTextLine}

* تم التحقق آلياً من خلو هذا الموعد من أي تعارض مع جدولكم أو القاعة أو المرحلة.

لمراجعة الجدول الأسبوعي: ${portalUrl}/dashboard/schedule
رقم الإشعار المرجعي: #${refCode} | ${departmentName}
  `.trim();

  const htmlContent = `
<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin: 0; padding: 16px; font-family: Tahoma, Arial, sans-serif; font-size: 15px; line-height: 1.7; direction: rtl; text-align: right;">
  <div style="max-width: 560px; margin: 0 auto;">
    <p style="margin: 0 0 12px;"><strong>سعادة ${doctorName} المحترم،</strong></p>
    <p style="margin: 0 0 16px;">تم اعتماد تعديل على موعد ومكان محاضرتكم بواسطة <strong>${coordinatorName}</strong>:</p>

    <div style="border-right: 3px solid #2563eb; padding: 4px 14px; margin: 16px 0;">
      <p style="margin: 6px 0;"><strong>المادة:</strong> [${courseCode}] ${courseName} (${lectureType})</p>
      <p style="margin: 6px 0;"><strong>المرحلة:</strong> ${stageName} (${studentCount} طالب)</p>
      <p style="margin: 6px 0;"><strong>اليوم والتوقيت الجديد:</strong> ${dayName} — <strong>${timeSlot}</strong></p>
      <p style="margin: 6px 0;"><strong>القاعة الجديدة:</strong> ${roomName} (${buildingName})</p>
    </div>

    ${oldHtmlLine}

    <p style="margin: 16px 0; font-size: 13.5px;">✓ تم التحقق آلياً من خلو الموعد من أي تعارض مع جدولكم أو القاعة أو المرحلة.</p>

    <p style="margin: 18px 0;">
      <a href="${portalUrl}/dashboard/schedule" style="color: #2563eb; font-weight: bold; text-decoration: underline;">عرض الجدول الأسبوعي في النظام &larr;</a>
    </p>

    <hr style="border: none; border-top: 1px solid #cbd5e1; margin: 20px 0;">
    <p style="margin: 0; font-size: 12px; color: #64748b;">
      ${departmentName} &bull; نظام تنظيم الجداول (ATS-System) &bull; مرجع #${refCode}
    </p>
  </div>
</body>
</html>
  `.trim();

  return await sendEmail({
    to: doctorEmail,
    toName: doctorName,
    subject,
    htmlContent,
    textContent,
  });
};

/**
 * Practical, mobile-friendly Official Timetable Published Email.
 */
export const sendTimetablePublishedEmail = async ({
  doctorEmail,
  doctorName,
  department,
  semester,
  portalUrl = process.env.CLIENT_URL || 'http://localhost:3000',
}) => {
  const subject = `اعتماد الجدول الدراسي الرسمي: ${department} (${semester})`;

  const textContent = `
سعادة ${doctorName} المحترم،

نحيطكم علماً بأنه تم اعتماد ونشر الجدول الدراسي الرسمي لـ ${department} (الفصل: ${semester}) بنسبة تعارض 0%.
تمت مراعاة أوقات التفرغ والاعتذارات المسجلة من قبلكم مسبقاً.

للاطلاع على جدولكم الشخصي: ${portalUrl}/dashboard/schedule
  `.trim();

  const htmlContent = `
<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin: 0; padding: 16px; font-family: Tahoma, Arial, sans-serif; font-size: 15px; line-height: 1.7; direction: rtl; text-align: right;">
  <div style="max-width: 560px; margin: 0 auto;">
    <p style="margin: 0 0 12px;"><strong>سعادة ${doctorName} المحترم،</strong></p>
    <p style="margin: 0 0 14px;">نحيطكم علماً بأنه تم اعتماد ونشر الجدول الدراسي الرسمي لـ <strong>${department}</strong> (الفصل الدراسي: <strong>${semester}</strong>) بنسبة تعارض 0%.</p>
    <p style="margin: 0 0 18px;">تمت مراعاة جميع أوقات التفرغ والاعتذارات المسجلة من قبلكم عند التوزيع.</p>
    <p style="margin: 18px 0;">
      <a href="${portalUrl}/dashboard/schedule" style="color: #2563eb; font-weight: bold; text-decoration: underline;">استعراض جدولي التدريسي &larr;</a>
    </p>
    <hr style="border: none; border-top: 1px solid #cbd5e1; margin: 20px 0;">
    <p style="margin: 0; font-size: 12px; color: #64748b;">نظام تنظيم الجداول الأكاديمية (ATS-System)</p>
  </div>
</body>
</html>
  `.trim();

  return await sendEmail({
    to: doctorEmail,
    toName: doctorName,
    subject,
    htmlContent,
    textContent,
  });
};
