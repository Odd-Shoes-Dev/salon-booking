import { NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { ONLINE_BOOKING_CLOSED_MESSAGE } from '@/lib/bookingMessages';

export { ONLINE_BOOKING_CLOSED_MESSAGE } from '@/lib/bookingMessages';

/**
 * Whether the public booking site is accepting new bookings.
 *
 * A salon with no booking_settings row yet is treated as enabled so salons that
 * haven't saved their settings aren't locked out; an explicit is_enabled = false
 * (set via Settings → Booking → Online Booking) turns the public site off.
 */
export async function isOnlineBookingEnabled(salonId: string): Promise<boolean> {
  const [settings] = await sql`
    SELECT is_enabled FROM booking_settings WHERE salon_id = ${salonId}
  `;
  return settings?.is_enabled !== false;
}

/** Shared 403 response for the public booking endpoints when online booking is off. */
export function onlineBookingClosedResponse() {
  return NextResponse.json(
    { error: ONLINE_BOOKING_CLOSED_MESSAGE, onlineBookingClosed: true },
    { status: 403 }
  );
}
