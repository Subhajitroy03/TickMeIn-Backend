import multer from 'multer';
import { env } from '../config/env';
import { AppError } from '../utils/app-error';

const XLSX_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream', // some clients send this for .xlsx
]);

export const excelUpload = multer({
  storage: multer.memoryStorage(), // nothing is written to disk (Vercel FS is read-only)
  limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 5 },
  fileFilter: (_req, file, cb) => {
    const okName = /\.xlsx$/i.test(file.originalname);
    if (!okName || !XLSX_MIMES.has(file.mimetype)) {
      return cb(new AppError(400, 'INVALID_FILE_TYPE', 'Only .xlsx Excel files are accepted'));
    }
    cb(null, true);
  },
}).single('file');
