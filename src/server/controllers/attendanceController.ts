import type { Response } from 'express';
import { Attendance } from '../models/Attendance.ts';
import { User } from '../models/User.ts';
import { db } from '../db.ts';
import { isMongoConnected } from '../db/mongodb.ts';
import type { AuthenticatedRequest } from '../middleware/auth.ts';

// ============================================================
// ATTENDANCE POLICY (INDIA STANDARD TIME)
// ============================================================

const APPLICATION_TIME_ZONE = 'Asia/Kolkata';
const PRESENT_UNTIL_MINUTES = 10 * 60; // 10:00 AM inclusive
const OFF_DAY_FROM_MINUTES = 10 * 60 + 30; // 10:30 AM inclusive

/** Generate date and time from one server clock instant. */
function getServerDateTime(): { date: string; time: string } {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: APPLICATION_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(now);

  const part = (type: string) =>
    parts.find((item) => item.type === type)?.value || '';

  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    time: `${part('hour')}:${part('minute')} ${part('dayPeriod')}`,
  };
}

function getServerDate(): string {
  return getServerDateTime().date;
}

function isValidDateKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** Convert a 12-hour AM/PM time string to minutes after midnight. */
function parseTimeToMinutes(value: string): number | null {
  if (typeof value !== 'string') return null;
  const match = value.trim().toUpperCase().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);
  if (!match) return null;

  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const period = match[3];

  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    hour < 1 ||
    hour > 12 ||
    minute < 0 ||
    minute > 59
  ) return null;

  if (period === 'PM' && hour !== 12) hour += 12;
  if (period === 'AM' && hour === 12) hour = 0;
  return hour * 60 + minute;
}

/**
 * Policy:
 * 12:00 AM–10:00 AM -> Present
 * 10:01 AM–10:29 AM -> Late
 * 10:30 AM onwards -> Off Day
 */
function calculateAttendanceStatus(
  checkInTime: string
): 'Present' | 'Late' | 'Off Day' {
  const minutes = parseTimeToMinutes(checkInTime);
  if (minutes === null) return 'Off Day';
  if (minutes <= PRESENT_UNTIL_MINUTES) return 'Present';
  if (minutes < OFF_DAY_FROM_MINUTES) return 'Late';
  return 'Off Day';
}

/**
 * Normalize older automatically-generated records that were saved as Late
 * before the 10:30 AM Off Day rule was deployed. This keeps the admin table,
 * status filter, and exports consistent. Records with other statuses are
 * preserved.
 */
function normalizeAttendanceRecord(record: any) {
  const raw = typeof record?.toObject === 'function' ? record.toObject() : record;
  const checkIn = raw?.checkIn;
  let status = raw?.status;

  if (status === 'Late' && typeof checkIn === 'string') {
    const minutes = parseTimeToMinutes(checkIn);
    if (minutes !== null && minutes >= OFF_DAY_FROM_MINUTES) {
      status = 'Off Day';
    }
  }

  return {
    id: raw?._id?.toString?.() || raw?.id,
    employeeId: raw?.employeeId?.toString?.() || raw?.employeeId,
    employeeName: raw?.employeeName,
    employeeEmail: raw?.employeeEmail,
    department: raw?.department,
    date: raw?.date,
    checkIn: raw?.checkIn,
    checkOut: raw?.checkOut,
    status,
    note: raw?.note,
    hoursWorked: raw?.hoursWorked,
  };
}

function calculateWorkDuration(checkIn: string, checkOut: string): string {
  const start = parseTimeToMinutes(checkIn);
  const end = parseTimeToMinutes(checkOut);
  if (start === null || end === null) return '0h 00m';

  let difference = end - start;
  if (difference < 0) difference += 24 * 60;
  if (difference <= 0) return '0h 00m';

  const hours = Math.floor(difference / 60);
  const minutes = difference % 60;
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

function sendStorageUnavailable(res: Response) {
  return res.status(503).json({
    error: 'Attendance database is unavailable. Please try again when the database connection is restored.',
  });
}

// ============================================================
// GET TODAY'S ATTENDANCE
// ============================================================

export async function getTodayAttendance(req: AuthenticatedRequest, res: Response) {
  const requestedDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
  const isAdmin = req.user?.role === 'admin';
  const today = isAdmin && requestedDate ? requestedDate : getServerDate();

  if (!isValidDateKey(today)) {
    return res.status(400).json({ error: 'Invalid attendance date. Expected YYYY-MM-DD.' });
  }

  try {
    if (isMongoConnected()) {
      if (isAdmin) {
        const records = await Attendance.find({ date: today }).sort({ checkIn: 1, employeeName: 1 });
        return res.json(records.map(normalizeAttendanceRecord));
      }

      const employeeId = req.user?.id;
      if (!employeeId) {
        return res.status(401).json({ error: 'Authenticated employee ID is missing.' });
      }
      const record = await Attendance.findOne({ employeeId, date: today });
      return res.json(record ? normalizeAttendanceRecord(record) : null);
    }

    if (process.env.NODE_ENV === 'production') return sendStorageUnavailable(res);
    if (isAdmin) {
      return res.json(db.getAttendance({ date: today }).map(normalizeAttendanceRecord));
    }
    const localRecord = db.getTodayRecord(req.user!.id, today);
    return res.json(localRecord ? normalizeAttendanceRecord(localRecord) : null);
  } catch (err: any) {
    console.error('[Attendance] getTodayAttendance error:', err?.message || err);
    return res.status(500).json({ error: 'Failed to load today attendance.' });
  }
}

// ============================================================
// GET ATTENDANCE HISTORY
// ============================================================

export async function getAttendance(req: AuthenticatedRequest, res: Response) {
  const { date, employeeId, status, search } = req.query as Record<string, string>;
  const isAdmin = req.user?.role === 'admin';

  if (date && !isValidDateKey(date)) {
    return res.status(400).json({ error: 'Invalid attendance date. Expected YYYY-MM-DD.' });
  }

  try {
    if (isMongoConnected()) {
      const query: Record<string, any> = {};
      if (!isAdmin) query.employeeId = req.user?.id;
      else if (employeeId) query.employeeId = employeeId;
      if (date) query.date = date;

      if (search) {
        query.$or = [
          { employeeName: { $regex: search, $options: 'i' } },
          { department: { $regex: search, $options: 'i' } },
          { note: { $regex: search, $options: 'i' } },
        ];
      }

      // Apply status filtering AFTER normalization so old Late records at
      // 10:30 AM or later are included when the user selects Off Day.
      const records = await Attendance.find(query).sort({ date: -1, checkIn: -1 });
      const normalized = records.map(normalizeAttendanceRecord);
      const filtered = status && status !== 'all'
        ? normalized.filter((record) => record.status === status)
        : normalized;
      return res.json(filtered);
    }

    if (process.env.NODE_ENV === 'production') return sendStorageUnavailable(res);
    const localRecords = isAdmin
      ? db.getAttendance({ date, employeeId, search })
      : db.getAttendance({ employeeId: req.user!.id, date, search });
    const normalized = localRecords.map(normalizeAttendanceRecord);
    const filtered = status && status !== 'all'
      ? normalized.filter((record) => record.status === status)
      : normalized;
    return res.json(filtered);
  } catch (err: any) {
    console.error('[Attendance] getAttendance error:', err?.message || err);
    return res.status(500).json({ error: 'Failed to load attendance records.' });
  }
}

// ============================================================
// CHECK IN
// ============================================================

export async function checkIn(req: AuthenticatedRequest, res: Response) {
  const user = req.user;
  if (!user?.id) {
    return res.status(401).json({ error: 'Authenticated employee is missing.' });
  }

  const serverDateTime = getServerDateTime();
  const attendanceDate = serverDateTime.date;
  const checkInTime = serverDateTime.time;
  const body = req.body || {};
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  const status = calculateAttendanceStatus(checkInTime);

  try {
    if (isMongoConnected()) {
      const existing = await Attendance.findOne({ employeeId: user.id, date: attendanceDate });
      if (existing) {
        return res.status(409).json({
          error: existing.checkOut
            ? 'You have already completed attendance for today.'
            : 'You have already checked in for today.',
        });
      }

      const record = await Attendance.create({
        employeeId: user.id,
        employeeName: user.name,
        employeeEmail: user.email,
        department: user.department,
        date: attendanceDate,
        checkIn: checkInTime,
        checkOut: null,
        status,
        note,
        hoursWorked: 'Active',
      });
      return res.json(normalizeAttendanceRecord(record));
    }

    if (process.env.NODE_ENV === 'production') return sendStorageUnavailable(res);
    const record = db.markCheckIn(user.id, attendanceDate, checkInTime, note);
    return res.json(normalizeAttendanceRecord(record));
  } catch (err: any) {
    if (err?.code === 11000) {
      return res.status(409).json({ error: 'You have already checked in for today.' });
    }
    console.error('[Attendance] checkIn error:', err?.message || err);
    return res.status(400).json({ error: err?.message || 'Check-in failed.' });
  }
}

// ============================================================
// CHECK OUT
// ============================================================

export async function checkOut(req: AuthenticatedRequest, res: Response) {
  const employeeId = req.user?.id;
  if (!employeeId) {
    return res.status(401).json({ error: 'Authenticated employee is missing.' });
  }

  const serverDateTime = getServerDateTime();
  const attendanceDate = serverDateTime.date;
  const checkOutTime = serverDateTime.time;
  const body = req.body || {};
  const note = typeof body.note === 'string' ? body.note.trim() : '';

  try {
    if (isMongoConnected()) {
      const record = await Attendance.findOne({ employeeId, date: attendanceDate });
      if (!record) return res.status(400).json({ error: 'No attendance record exists for today.' });
      if (!record.checkIn) return res.status(400).json({ error: 'Check in record required before check out.' });
      if (record.checkOut) {
        return res.status(400).json({ error: 'This attendance record has already been checked out.' });
      }

      record.checkOut = checkOutTime;
      record.hoursWorked = calculateWorkDuration(record.checkIn, checkOutTime);
      if (note) record.note = record.note ? `${record.note} · ${note}` : note;
      await record.save();
      return res.json(normalizeAttendanceRecord(record));
    }

    if (process.env.NODE_ENV === 'production') return sendStorageUnavailable(res);
    const record = db.markCheckOut(employeeId, attendanceDate, checkOutTime, note);
    return res.json(normalizeAttendanceRecord(record));
  } catch (err: any) {
    console.error('[Attendance] checkOut error:', err?.message || err);
    return res.status(400).json({ error: err?.message || 'Check-out failed.' });
  }
}

// ============================================================
// ADMIN MANUAL ATTENDANCE
// ============================================================

export async function addManualAttendance(req: AuthenticatedRequest, res: Response) {
  const { employeeId, date, checkIn, checkOut, status, note, hoursWorked } = req.body || {};

  if (!employeeId || !date || !status) {
    return res.status(400).json({ error: 'Employee, date, and status are required.' });
  }
  if (!isValidDateKey(date)) {
    return res.status(400).json({ error: 'Invalid attendance date. Expected YYYY-MM-DD.' });
  }

  const allowedStatuses = ['Present', 'Late', 'Off Day', 'Absent', 'On Leave'];
  if (!allowedStatuses.includes(status)) {
    return res.status(400).json({ error: 'Invalid attendance status.' });
  }

  try {
    if (isMongoConnected()) {
      const mongoUser = await User.findById(employeeId);
      if (!mongoUser) return res.status(404).json({ error: 'Employee not found.' });

      const existing = await Attendance.findOne({ employeeId, date });
      if (existing) {
        return res.status(409).json({
          error: 'Attendance already exists for this employee on this date.',
        });
      }

      const calculatedHours = checkIn && checkOut
        ? calculateWorkDuration(checkIn, checkOut)
        : '0h 00m';
      const created = await Attendance.create({
        employeeId,
        employeeName: mongoUser.name,
        employeeEmail: mongoUser.email,
        department: mongoUser.department,
        date,
        checkIn: checkIn || null,
        checkOut: checkOut || null,
        status,
        note: note || '',
        hoursWorked: hoursWorked || calculatedHours,
      });
      return res.status(201).json(normalizeAttendanceRecord(created));
    }

    if (process.env.NODE_ENV === 'production') return sendStorageUnavailable(res);
    const user = db.getUserById(employeeId);
    if (!user) return res.status(404).json({ error: 'Employee not found.' });

    const calculatedHours = checkIn && checkOut
      ? calculateWorkDuration(checkIn, checkOut)
      : '0h 00m';
    const record = db.saveManualAttendance({
      employeeId,
      employeeName: user.name,
      employeeEmail: user.email,
      department: user.department,
      date,
      checkIn: checkIn || null,
      checkOut: checkOut || null,
      status,
      note: note || '',
      hoursWorked: hoursWorked || calculatedHours,
    });
    return res.status(201).json(normalizeAttendanceRecord(record));
  } catch (err: any) {
    console.error('[Attendance] addManualAttendance error:', err?.message || err);
    return res.status(500).json({ error: err?.message || 'Failed to save attendance record.' });
  }
}
