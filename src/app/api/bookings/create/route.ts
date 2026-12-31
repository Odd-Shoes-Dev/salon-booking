import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { sql } from '@/lib/db';
import { getSalonByDomain, getSalonBySubdomain } from '@/lib/tenants';
import { getAvailableSlots } from '@/lib/slots';
import { sendBookingConfirmationSms, sendNewBookingAlertSms } from '@/lib/sms';
import { getCurrentClient } from '@/lib/auth';
import { REQUIRE_PHONE_VERIFICATION } from '@/lib/featureFlags';
import { isOnlineBookingEnabled, onlineBookingClosedResponse } from '@/lib/bookingSettings';

interface ServiceLine {
  service_id: string;
  staff_id?: string | null;
  start_time: string;
}

interface PreparedBooking {
  id: string;
  serviceId: string;
  serviceName: string;
  staffId: string;
  staffName: string;
  branchId: string | null;
  startTime: string;
  endTime: string;
  price: number;
}

function timeToMinutes(time: string): number {
  const [hours, minutes] = time.slice(0, 5).split(':').map(Number);
  return hours * 60 + minutes;
}

// POST /api/bookings/create  — no auth required
// Accepts either a single booking (legacy service_id/staff_id/start_time) or
// multiple services via a `services` array — mirrors the main system's format.
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { guest_name, guest_phone, booking_date, notes, skipVerification } = body;

    const serviceLines: ServiceLine[] = Array.isArray(body.services)
      ? body.services
      : [{ service_id: body.service_id, staff_id: body.staff_id, start_time: body.start_time }];

    // Input validation
    if (!guest_name?.trim() || !guest_phone?.trim() || !booking_date || serviceLines.length === 0 ||
        serviceLines.some(l => !l.service_id || typeof l.start_time !== 'string' || !l.start_time)) {
      return NextResponse.json({ error: 'All required fields must be provided.' }, { status: 400 });
    }
    if (guest_name.length > 100 || guest_phone.length > 30) {
      return NextResponse.json({ error: 'Invalid input length.' }, { status: 400 });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(booking_date)) {
      return NextResponse.json({ error: 'Invalid date format.' }, { status: 400 });
    }

    const host      = request.headers.get('x-custom-domain') ?? '';
    const subdomain = request.headers.get('x-salon-subdomain') ?? 'posh';
    const salon     = host
      ? await getSalonByDomain(host)
      : await getSalonBySubdomain(subdomain);
    if (!salon) return NextResponse.json({ error: 'Salon not found' }, { status: 404 });
    if (!(await isOnlineBookingEnabled(salon.id))) return onlineBookingClosedResponse();

    // Link this booking to a real client:
    //  - Logged in (OTP-verified session)         -> use that client, no further checks.
    //  - Phone matches an EXISTING client, unverified -> don't silently attach to a
    //    stranger's profile (they could have typed someone else's number by mistake
    //    or on purpose). Ask the caller to verify via OTP first, unless they've
    //    explicitly opted to continue as an unlinked guest (skipVerification).
    //  - Phone doesn't match anyone                -> brand-new number, nothing to
    //    impersonate, so create the client immediately from what they typed. Any
    //    later booking with this number is now "recognized" and goes through the
    //    verification branch above.
    // resolvedClientName is the salon's own saved name for this client (when
    // known) — used in the owner alert instead of whatever was typed, since
    // that's the name staff actually recognize a returning client by.
    let clientId: string | null = null;
    let resolvedClientName: string | null = null;
    const loggedInClient = await getCurrentClient();
    if (loggedInClient && loggedInClient.salon_id === salon.id) {
      clientId = loggedInClient.id;
      resolvedClientName = loggedInClient.name;
    } else {
      const [matchedClient] = await sql`
        SELECT id FROM clients
        WHERE salon_id = ${salon.id} AND phone = ${guest_phone.trim()} AND is_active = true
      `;
      if (matchedClient) {
        if (REQUIRE_PHONE_VERIFICATION && !skipVerification) {
          return NextResponse.json({ requiresVerification: true });
        }
        clientId = null; // unverified (or verification currently disabled) — stays unlinked
      } else {
        let registrationBranchId: string | null = null;
        const [firstBranch] = await sql`
          SELECT id FROM branches WHERE salon_id = ${salon.id} AND deleted_at IS NULL
          ORDER BY created_at ASC LIMIT 1
        `;
        registrationBranchId = firstBranch?.id ?? null;

        const [newClient] = await sql`
          INSERT INTO clients (salon_id, name, phone, registered_at_branch_id)
          VALUES (${salon.id}, ${guest_name.trim()}, ${guest_phone.trim()}, ${registrationBranchId})
          RETURNING id
        `;
        clientId = newClient.id;
        resolvedClientName = guest_name.trim(); // identical to typed name — just created from it
      }
    }

    // Minimum advance notice — configurable per salon (booking_settings.min_advance_minutes),
    // checked precisely in East Africa Time regardless of server timezone.
    const [settings] = await sql`
      SELECT min_advance_minutes, buffer_minutes, auto_confirm_bookings
      FROM booking_settings WHERE salon_id = ${salon.id}
    `;
    const minAdvance = settings?.min_advance_minutes ?? 60;
    const bufferMinutes = Number(settings?.buffer_minutes ?? 15);
    const bookingStatus: 'pending' | 'confirmed' =
      settings?.auto_confirm_bookings === true ? 'confirmed' : 'pending';

    const now = new Date();
    const localNow  = new Date(now.toLocaleString('en-US', { timeZone: 'Africa/Nairobi' }));
    const localDate = localNow.toISOString().split('T')[0];
    const currentMin = localNow.getHours() * 60 + localNow.getMinutes();

    const [by, bm, bd] = booking_date.split('-').map(Number);
    const [ly, lm, ld] = localDate.split('-').map(Number);
    const dayDiff = Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ly, lm - 1, ld)) / 86400000);

    if (dayDiff < 0) {
      return NextResponse.json({ error: 'Cannot book a date in the past.' }, { status: 400 });
    }
    for (const line of serviceLines) {
      const [sh, sm] = line.start_time.split(':').map(Number);
      const requestedMin = dayDiff * 1440 + sh * 60 + sm;
      if (requestedMin < currentMin + minAdvance) {
        return NextResponse.json(
          { error: `Bookings require at least ${minAdvance} minutes notice. For sooner appointments please call us directly.` },
          { status: 400 }
        );
      }
    }

    // Rate limit: max 3 pending/confirmed bookings per phone per salon per day,
    // counting this request's own lines so a multi-service request can't bypass it.
    const [rateCheck] = await sql`
      SELECT COUNT(*) AS cnt FROM bookings
      WHERE salon_id    = ${salon.id}
        AND guest_phone = ${guest_phone.trim()}
        AND booking_date = ${booking_date}
        AND status IN ('pending', 'confirmed')
    `;
    if (Number(rateCheck?.cnt ?? 0) + serviceLines.length > 3) {
      return NextResponse.json(
        { error: 'Maximum bookings reached for this phone number on this date.' },
        { status: 429 }
      );
    }

    const preparedBookings: PreparedBooking[] = [];

    for (const line of serviceLines) {
      // Verify service belongs to this salon
      const [service] = await sql`
        SELECT id, name, price, duration_minutes FROM services
        WHERE id = ${line.service_id} AND salon_id = ${salon.id} AND is_active = true
      `;
      if (!service) return NextResponse.json({ error: 'Service not found.' }, { status: 404 });

      const startTime = line.start_time.slice(0, 5);
      const [sh, sm] = startTime.split(':').map(Number);
      const endMinutes = sh * 60 + sm + service.duration_minutes;
      const end_time = `${String(Math.floor(endMinutes / 60)).padStart(2, '0')}:${String(endMinutes % 60).padStart(2, '0')}`;

      const availableSlots = await getAvailableSlots(
        salon.id,
        booking_date,
        service.duration_minutes,
        line.staff_id ?? undefined
      );
      const requestedSlot = availableSlots.find(slot => slot.startTime === startTime);
      if (!requestedSlot) {
        return NextResponse.json(
          { error: `The selected time for ${service.name} is no longer available. Please choose another slot.` },
          { status: 409 }
        );
      }

      const worker = requestedSlot.availableStaff.find(candidate =>
        !preparedBookings.some(previous => {
          if (previous.staffId !== candidate.id) return false;
          const previousStart = timeToMinutes(previous.startTime);
          const previousEnd = timeToMinutes(previous.endTime);
          const requestedStart = timeToMinutes(startTime);
          const requestedEnd = timeToMinutes(end_time);
          return requestedStart < previousEnd + bufferMinutes &&
            requestedEnd + bufferMinutes > previousStart;
        })
      );
      if (!worker) {
        return NextResponse.json(
          { error: `No staff member can take ${service.name} at that time. Please choose another time or staff member.` },
          { status: 409 }
        );
      }

      const [workerDetails] = await sql`
        SELECT id, name, branch_id FROM workers
        WHERE id = ${worker.id} AND salon_id = ${salon.id} AND is_active = true
      `;
      if (!workerDetails) {
        return NextResponse.json({ error: 'Staff member not found.' }, { status: 404 });
      }

      preparedBookings.push({
        id: randomUUID(),
        serviceId: service.id,
        serviceName: service.name,
        staffId: workerDetails.id,
        staffName: workerDetails.name,
        branchId: workerDetails.branch_id,
        startTime,
        endTime: end_time,
        price: Number(service.price),
      });
    }

    const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const slug = (salon.subdomain ?? subdomain).toUpperCase().slice(0, 6);
    const bookingNumberPrefix = `${slug}-${today}-`;
    const requestedBookings = JSON.stringify(preparedBookings.map(booking => ({
      id: booking.id,
      staff_id: booking.staffId,
      start_time: booking.startTime,
      end_time: booking.endTime,
    })));

    // Serialize online booking creation per salon. Each insert checks every
    // requested slot against existing bookings; the request inserts all lines
    // or none if any slot was taken while the customer was completing the form.
    const insertQueries = preparedBookings.map(booking => sql`
      WITH requested AS (
        SELECT * FROM jsonb_to_recordset(${requestedBookings}::jsonb)
          AS r(id uuid, staff_id uuid, start_time time, end_time time)
      ),
      next_sequence AS (
        SELECT COUNT(*) + 1 AS seq
        FROM bookings
        WHERE salon_id = ${salon.id}
          AND booking_number LIKE ${bookingNumberPrefix + '%'}
      )
      INSERT INTO bookings (
        id, salon_id, branch_id, client_id, guest_name, guest_phone,
        staff_id, service_id, booking_date, start_time, end_time,
        status, notes, booking_number
      )
      SELECT
        ${booking.id}, ${salon.id}, ${booking.branchId}, ${clientId},
        ${guest_name.trim()}, ${guest_phone.trim()},
        ${booking.staffId}, ${booking.serviceId}, ${booking_date},
        ${booking.startTime}, ${booking.endTime},
        ${bookingStatus}, ${notes?.trim() || null},
        ${bookingNumberPrefix} || LPAD(next_sequence.seq::text, 3, '0')
      FROM next_sequence
      WHERE NOT EXISTS (
        SELECT 1
        FROM requested r
        JOIN bookings b
          ON b.salon_id = ${salon.id}
         AND b.booking_date = ${booking_date}
         AND b.staff_id = r.staff_id
         AND b.status IN ('pending', 'confirmed')
         AND NOT EXISTS (SELECT 1 FROM requested own WHERE own.id = b.id)
        WHERE (${booking_date}::date + r.start_time) <
              (b.booking_date + b.end_time + (${bufferMinutes} * INTERVAL '1 minute'))
          AND (${booking_date}::date + r.end_time + (${bufferMinutes} * INTERVAL '1 minute')) >
              (b.booking_date + b.start_time)
      )
      RETURNING id, booking_number
    `);

    const transactionResults = await sql.transaction([
      sql`SELECT pg_advisory_xact_lock(73041, hashtext(${salon.id}))`,
      ...insertQueries,
    ]);
    const insertedRows = transactionResults.slice(1).map(rows => rows[0]);
    if (insertedRows.length !== preparedBookings.length || insertedRows.some(row => !row)) {
      return NextResponse.json(
        { error: 'A selected time was just taken. Please choose another slot.' },
        { status: 409 }
      );
    }

    const createdBookings = preparedBookings.map((booking, index) => ({
      ...booking,
      bookingNumber: insertedRows[index].booking_number as string,
    }));

    // Send the customer each service's reference, assigned staff member and time.
    const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? '';
    const formattedDate = new Date(booking_date + 'T12:00:00').toLocaleDateString('en-GB', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    });
    const serviceSummary = createdBookings.map(b => b.serviceName).join(', ');
    const firstTime = createdBookings[0].startTime.slice(0, 5);
    const refSummary = createdBookings.map(b => b.bookingNumber).join(', ');

    await sendBookingConfirmationSms({
      customerPhone: guest_phone.trim(),
      customerName: guest_name.trim(),
      salonName: salon.name,
      bookingDate: formattedDate,
      status: bookingStatus,
      bookings: createdBookings.map(({ bookingNumber, serviceName, staffName, startTime, price }) => ({
        bookingNumber,
        serviceName,
        staffName,
        startTime,
        price,
      })),
      appUrl,
    });

    if (salon.phone) {
      const typedName = guest_name.trim();
      const primaryName = resolvedClientName ?? typedName;
      const bookedAsName = resolvedClientName && resolvedClientName.toLowerCase() !== typedName.toLowerCase()
        ? typedName
        : undefined;

      sendNewBookingAlertSms({
        ownerPhone: salon.phone,
        customerName: primaryName,
        status: bookingStatus,
        bookedAsName,
        customerPhone: guest_phone.trim(),
        bookingNumber: refSummary,
        bookingDate: formattedDate,
        startTime: firstTime,
        serviceName: serviceSummary,
      });
    }

    return NextResponse.json({
      bookingNumbers: createdBookings.map(b => b.bookingNumber),
      bookingNumber: createdBookings[0].bookingNumber, // legacy single-booking consumers
      status: bookingStatus,
      salonName: salon.name,
      salonPhone: salon.phone,
      bookings: createdBookings.map(({ bookingNumber, serviceName, staffName, startTime, endTime, price }) => ({
        bookingNumber,
        serviceName,
        staffName,
        startTime,
        endTime,
        price,
      })),
      bookingDate: booking_date,
      guestName: guest_name.trim(),
      guestPhone: guest_phone.trim(),
    }, { status: 201 });

  } catch (err) {
    console.error('bookings/create error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
