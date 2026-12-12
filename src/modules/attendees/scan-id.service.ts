import { attendees } from '../../db/schema';
import type { Tx } from '../../config/database';
import { AppError } from '../../utils/app-error';
import { generateScanId } from '../../utils/scan-id';

const MAX_SCAN_ID_ATTEMPTS = 10;

export async function insertAttendeeWithGeneratedScanId(
  tx: Tx,
  values: Omit<typeof attendees.$inferInsert, 'scanId'>,
) {
  for (let attempt = 0; attempt < MAX_SCAN_ID_ATTEMPTS; attempt++) {
    const [attendee] = await tx.insert(attendees)
      .values({ ...values, scanId: generateScanId() })
      .onConflictDoNothing({ target: [attendees.scanId] })
      .returning();
    if (attendee) return attendee;
  }
  throw new AppError(500, 'SCAN_ID_GENERATION_FAILED', 'Could not generate a unique Scan ID');
}
