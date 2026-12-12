import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { attendees } from '../src/db/schema';
import { generateScanId } from '../src/utils/scan-id';
import { ADMIN, api, asAdmin, makeAttendee, resetDb, seedEvent } from './helpers';

describe('Scan ID generation and immutability', () => {
  it('generates unique 10-character IDs without ambiguous characters', () => {
    const ids = Array.from({ length: 1000 }, () => generateScanId());
    expect(ids.every((id) => /^[A-HJ-NP-Z2-9]{10}$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('ignores client Scan IDs on create and update, while the database enforces global uniqueness and immutability', async () => {
    await resetDb();
    const event = await seedEvent();
    const token = (await api().post('/api/v1/auth/admin/login').send(ADMIN)).body.data.token as string;
    const path = `/api/v1/admin/events/${event.id}/attendees`;
    const created = await asAdmin(token).post(path).send({
      orderId: 'SCAN-ID-ONE', name: 'Generated', scanId: 'AAAAAAAAAA',
    });

    expect(created.status).toBe(201);
    expect(created.body.data.scanId).toMatch(/^[A-HJ-NP-Z2-9]{10}$/);
    expect(created.body.data.scanId).not.toBe('AAAAAAAAAA');

    const changed = await asAdmin(token).put(`${path}/${created.body.data.id}`)
      .send({ name: 'Updated', scanId: 'BBBBBBBBBB' });
    expect(changed.status).toBe(200);
    expect(changed.body.data.scanId).toBe(created.body.data.scanId);

    await expect(makeAttendee('SCAN-ID-TWO', { scanId: created.body.data.scanId })).rejects.toThrow();
    await expect(db.update(attendees).set({ scanId: 'BBBBBBBBBB' })).rejects.toThrow();
  });

  it('exposes event codeFormat on event endpoints and supports searching attendees by scanId', async () => {
    await resetDb();
    const event = await seedEvent();
    const token = (await api().post('/api/v1/auth/admin/login').send(ADMIN)).body.data.token as string;
    const path = `/api/v1/admin/events/${event.id}/attendees`;

    const updatedConfig = await asAdmin(token).put(`/api/v1/admin/events/${event.id}/attendee-config`).send({ codeFormat: 'QR' });
    expect(updatedConfig.status).toBe(200);
    expect(updatedConfig.body.data.codeFormat).toBe('QR');

    const eventRes = await asAdmin(token).get(`/api/v1/admin/events/${event.id}`);
    expect(eventRes.status).toBe(200);
    expect(eventRes.body.data.codeFormat).toBe('QR');

    const created = await asAdmin(token).post(path).send({ orderId: 'SCAN-SEARCH-1', name: 'Find By Scan' });
    expect(created.status).toBe(201);
    const scanId = created.body.data.scanId as string;

    const byQ = await asAdmin(token).get(`${path}?q=${scanId}`);
    expect(byQ.status).toBe(200);
    expect(byQ.body.data.items.map((item: { scanId: string }) => item.scanId)).toEqual([scanId]);

    const byScanId = await asAdmin(token).get(`${path}?scanId=${scanId}`);
    expect(byScanId.status).toBe(200);
    expect(byScanId.body.data.items.map((item: { scanId: string }) => item.scanId)).toEqual([scanId]);
  });
});
