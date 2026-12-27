import { calculateNights, formatNaira, isValidDateString, sanitizeText, todayInLagos } from '../utils/http.js';

const DEFAULT_HOSILA_BASE = 'https://api.depalmshotel.com';
const ROOMS_CACHE_TTL_MS = 60_000;

let roomsCache = {
  data: null,
  expiresAt: 0,
};

function getHosilaBaseUrl(env) {
  const base = (env?.HOSILA_API_BASE || DEFAULT_HOSILA_BASE).trim().replace(/\/+$/, '');
  return `${base}/api/v1/booking-engine`;
}

function getHosilaKey(env) {
  const key = (env?.HOSILA_API_KEY || '').trim();
  if (!key) {
    const err = new Error('Hosila Booking Engine API key is not configured.');
    err.httpStatus = 503;
    throw err;
  }
  return key;
}

function addDaysIso(isoDate, days) {
  const ms = Date.parse(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(ms)) return isoDate;
  return new Date(ms + days * 86400000).toISOString().slice(0, 10);
}

export function slugifyRoomName(name) {
  const raw = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\b(room|suite)s?\b/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (raw.includes('mini') && raw.includes('deluxe')) return 'mini-deluxe';
  if (raw.includes('super') && raw.includes('deluxe')) return 'super-deluxe';
  if (raw.includes('royal')) return 'royal';
  if (raw.includes('special')) return 'special';
  if (raw.includes('ambassador')) return 'ambassadorial';
  if (raw.includes('president')) return 'presidential';
  return raw || 'room';
}

function extractHosilaErrorMessage(payload, status) {
  if (!payload) return `Hosila API returned HTTP ${status}.`;
  if (typeof payload.detail === 'string' && payload.detail.trim()) return payload.detail.trim();
  if (Array.isArray(payload.detail) && payload.detail.length) {
    const msgs = payload.detail
      .map((item) => {
        const loc = Array.isArray(item.loc) ? item.loc[item.loc.length - 1] : '';
        return loc ? `${loc}: ${item.msg}` : item.msg;
      })
      .filter(Boolean);
    if (msgs.length) return msgs.join('; ');
  }
  if (typeof payload.message === 'string' && payload.message.trim()) return payload.message.trim();
  if (typeof payload.error === 'string' && payload.error.trim()) return payload.error.trim();
  return `Hosila API request failed (${status}).`;
}

async function hosilaFetch(env, path, options = {}) {
  const url = `${getHosilaBaseUrl(env)}${path}`;
  const key = getHosilaKey(env);
  const headers = {
    Accept: 'application/json',
    'X-Hosila-Key': key,
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {}),
  };

  const res = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(extractHosilaErrorMessage(payload, res.status));
    err.httpStatus = res.status;
    err.payload = payload;
    throw err;
  }
  return payload;
}

export function normalizeHosilaRoomType(rt, nights = 1) {
  const slug = slugifyRoomName(rt.name);
  const rate = Number(rt.rate_per_night || 0);
  const subtotal = Number(rt.estimated_subtotal ?? rate * nights);
  const breakfastIncluded = slug !== 'mini-deluxe';
  return {
    id: rt.id,
    roomTypeId: rt.id,
    slug,
    name: rt.name,
    ratePerNight: rate,
    normalRate: rate,
    discountRate: null,
    activeRateType: 'normal',
    effectiveRate: rate,
    formattedNormalRate: formatNaira(rate),
    formattedDiscountRate: null,
    formattedEffectiveRate: formatNaira(rate),
    estimatedSubtotal: subtotal,
    formattedEstimatedSubtotal: formatNaira(subtotal),
    maxOccupancy: Number(rt.max_occupancy || 2),
    availableRooms: Number(rt.available_rooms ?? 0),
    isActive: true,
    breakfastIncluded,
  };
}

export function normalizeHosilaReservation(raw) {
  if (!raw) return null;
  const totalAmount = Number(raw.quoted_total || 0);
  const depositPaid = Number(raw.deposit_paid || 0);
  const creditApplied = Number(raw.credit_applied || 0);
  const balanceRemaining =
    raw.balance_due != null
      ? Number(raw.balance_due)
      : Math.max(0, totalAmount - depositPaid - creditApplied);
  const amountPaid = Math.min(totalAmount, Math.max(depositPaid, depositPaid + creditApplied));
  const nights = Number(raw.nights || 1);
  const status = String(raw.status || 'pending_payment').toLowerCase();
  const paymentRequired =
    raw.payment_required !== undefined ? Boolean(raw.payment_required) : balanceRemaining > 0;

  let paymentStatus = 'pending';
  if ((totalAmount > 0 && balanceRemaining <= 0) || (status === 'confirmed' && !paymentRequired)) {
    paymentStatus = 'successful';
  } else if (amountPaid > 0 || creditApplied > 0) {
    paymentStatus = 'processing';
  } else if (status === 'cancelled') {
    paymentStatus = 'failed';
  }

  const remCredit =
    raw.remaining_credit_balance != null ? Number(raw.remaining_credit_balance) : null;

  return {
    id: raw.reservation_id || null,
    bookingReference: raw.reference_number || '',
    returningGuest: Boolean(raw.returning_guest),
    status,
    paymentStatus,
    paymentRequired,
    guestName: raw.guest_name || '',
    guestEmail: raw.guest_email || '',
    guestPhone: raw.guest_phone || '',
    checkInDate: raw.check_in_date || '',
    checkOutDate: raw.check_out_date || '',
    nights,
    adults: Number(raw.adults || 1),
    children: Number(raw.children || 0),
    numGuests: Number(raw.adults || 1) + Number(raw.children || 0),
    totalRooms: Number(raw.total_rooms || 1),
    isGroupBooking: Boolean(raw.is_group_booking),
    roomSummary: raw.room_type || '',
    specialRequests: raw.special_requests || '',
    currency: raw.currency || 'NGN',
    totalAmount,
    formattedTotalAmount: formatNaira(totalAmount),
    depositPaid,
    formattedDepositPaid: formatNaira(depositPaid),
    creditApplied,
    formattedCreditApplied: formatNaira(creditApplied),
    remainingCreditBalance: remCredit,
    formattedRemainingCreditBalance: remCredit != null ? formatNaira(remCredit) : null,
    amountPaid,
    formattedAmountPaid: formatNaira(amountPaid),
    balanceRemaining,
    formattedBalanceRemaining: formatNaira(balanceRemaining),
    canModify: raw.can_modify !== undefined ? Boolean(raw.can_modify) : status !== 'cancelled' && status !== 'checked_in',
    canSelfCancel: raw.can_self_cancel !== undefined ? Boolean(raw.can_self_cancel) : depositPaid === 0 && status === 'pending_payment',
    hotelPhone: raw.hotel_phone || '+234 915 311 1592',
    rooms: Array.isArray(raw.rooms)
      ? raw.rooms.map((r) => ({
          roomTypeId: r.room_type_id,
          categorySlug: slugifyRoomName(r.room_type_name),
          name: r.room_type_name,
          quantity: Number(r.quantity || 1),
          nightlyRate: Number(r.rate_per_night || 0),
          formattedNightlyRate: formatNaira(r.rate_per_night || 0),
          subtotal: Number(r.line_total ?? r.line_subtotal ?? 0),
          formattedSubtotal: formatNaira(r.line_total ?? r.line_subtotal ?? 0),
          nights,
          adults: Number(r.adults || 1),
          children: Number(r.children || 0),
        }))
      : [],
  };
}

export function resolveHosilaRoomType(roomTypes, query) {
  if (!Array.isArray(roomTypes) || !roomTypes.length || !query) return null;
  const raw = String(query).trim();
  const lower = raw.toLowerCase();
  const targetSlug = slugifyRoomName(raw);

  return (
    roomTypes.find((r) => r.id === raw || r.roomTypeId === raw) ||
    roomTypes.find((r) => r.slug === targetSlug) ||
    roomTypes.find((r) => String(r.name || '').toLowerCase() === lower) ||
    roomTypes.find((r) => String(r.name || '').toLowerCase().includes(lower) || lower.includes(r.slug)) ||
    null
  );
}

export async function pingHosila(env) {
  return hosilaFetch(env, '/ping', { method: 'GET' });
}

export async function lookupHosilaGuest(env, { email, phone } = {}) {
  const cleanEmail = sanitizeText(email || '', 160).toLowerCase();
  const cleanPhone = sanitizeText(phone || '', 50);
  if (!cleanEmail || !cleanPhone) {
    const err = new Error('Both email address and phone number are required to look up a returning guest.');
    err.httpStatus = 400;
    throw err;
  }

  const data = await hosilaFetch(env, '/guests/lookup', {
    method: 'POST',
    body: { email: cleanEmail, phone: cleanPhone },
  });

  const creditBalance = data.credit_balance != null ? Number(data.credit_balance) : null;
  return {
    found: Boolean(data.found),
    verifiedMatch: Boolean(data.verified_match),
    returningGuest: Boolean(data.returning_guest),
    guestName: data.guest_name || null,
    firstName: data.first_name || null,
    hasCreditBalance: Boolean(data.has_credit_balance),
    creditBalance,
    formattedCreditBalance: creditBalance != null ? formatNaira(creditBalance) : null,
    currency: data.currency || 'NGN',
    totalStays: Number(data.total_stays || 0),
    canApplyCreditOnline: Boolean(data.can_apply_credit_online),
  };
}

export async function getHosilaAvailability(env, checkIn, checkOut) {
  if (!isValidDateString(checkIn) || !isValidDateString(checkOut)) {
    const err = new Error('Please provide valid check-in and check-out dates (YYYY-MM-DD).');
    err.httpStatus = 400;
    throw err;
  }
  const today = todayInLagos();
  if (checkIn < today) {
    const err = new Error(`Check-in date (${checkIn}) cannot be in the past. Today is ${today}.`);
    err.httpStatus = 400;
    throw err;
  }
  const nights = calculateNights(checkIn, checkOut);
  if (!nights) {
    const err = new Error('Check-out date must be after check-in date (max 90 nights).');
    err.httpStatus = 400;
    throw err;
  }

  const data = await hosilaFetch(
    env,
    `/availability?check_in=${encodeURIComponent(checkIn)}&check_out=${encodeURIComponent(checkOut)}`,
    { method: 'GET' }
  );

  const normalizedNights = Number(data.nights || nights);
  const rooms = (data.room_types || []).map((rt) => normalizeHosilaRoomType(rt, normalizedNights));

  return {
    hotelName: data.hotel_name || 'De Palms Hotel',
    currency: data.currency || 'NGN',
    checkIn: data.check_in || checkIn,
    checkOut: data.check_out || checkOut,
    nights: normalizedNights,
    maxRoomsPerBooking: Number(data.max_rooms_per_booking || 5),
    rooms,
  };
}

export async function getCachedHosilaRooms(env) {
  const now = Date.now();
  if (roomsCache.data && now < roomsCache.expiresAt) {
    return roomsCache.data;
  }

  const checkIn = todayInLagos();
  const checkOut = addDaysIso(checkIn, 1);
  const avail = await getHosilaAvailability(env, checkIn, checkOut);
  roomsCache = {
    data: avail.rooms,
    expiresAt: now + ROOMS_CACHE_TTL_MS,
  };
  return avail.rooms;
}

export async function buildHosilaQuote(env, items, checkIn, checkOut) {
  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error('Please select at least one room category.');
    err.httpStatus = 400;
    throw err;
  }
  const avail = await getHosilaAvailability(env, checkIn, checkOut);

  let totalRooms = 0;
  let totalAmount = 0;
  const lineItems = [];

  for (const reqItem of items) {
    const qty = Math.max(1, Math.round(Number(reqItem.quantity || 1)));
    const match = resolveHosilaRoomType(avail.rooms, reqItem.roomTypeId || reqItem.categorySlug || reqItem.roomCategory);
    if (!match) {
      const err = new Error(`Room category "${reqItem.categorySlug || reqItem.roomTypeId}" not found.`);
      err.httpStatus = 404;
      throw err;
    }
    if (match.availableRooms < qty) {
      const err = new Error(
        match.availableRooms === 0
          ? `${match.name} is sold out for ${avail.checkIn} to ${avail.checkOut}.`
          : `Only ${match.availableRooms} ${match.name}(s) available for ${avail.checkIn} to ${avail.checkOut}.`
      );
      err.httpStatus = 409;
      throw err;
    }
    totalRooms += qty;
    const subtotal = match.ratePerNight * qty * avail.nights;
    totalAmount += subtotal;
    lineItems.push({
      roomTypeId: match.id,
      slug: match.slug,
      name: match.name,
      quantity: qty,
      nights: avail.nights,
      nightlyRate: match.ratePerNight,
      formattedNightlyRate: formatNaira(match.ratePerNight),
      subtotal,
      formattedSubtotal: formatNaira(subtotal),
      availableRooms: match.availableRooms,
    });
  }

  if (totalRooms > avail.maxRoomsPerBooking) {
    const err = new Error(
      `Online bookings support up to ${avail.maxRoomsPerBooking} rooms per reservation. For ${totalRooms}+ rooms or group rates, please contact Front Desk on +234 915 311 1592.`
    );
    err.httpStatus = 400;
    throw err;
  }

  return {
    checkIn: avail.checkIn,
    checkOut: avail.checkOut,
    nights: avail.nights,
    totalRooms,
    currency: avail.currency,
    totalAmount,
    formattedTotalAmount: formatNaira(totalAmount),
    items: lineItems,
  };
}

export async function resolveItemsToHosilaRooms(env, items, checkIn, checkOut, defaultAdults = 1, defaultChildren = 0) {
  const avail = await getHosilaAvailability(env, checkIn, checkOut);
  const resolved = [];
  let totalRooms = 0;

  for (const item of items) {
    const qty = Math.max(1, Math.round(Number(item.quantity || 1)));
    const match = resolveHosilaRoomType(avail.rooms, item.roomTypeId || item.room_type_id || item.categorySlug || item.roomCategory);
    if (!match) {
      const err = new Error(`Room category "${item.categorySlug || item.roomTypeId}" was not found in Hosila.`);
      err.httpStatus = 404;
      throw err;
    }
    totalRooms += qty;
    resolved.push({
      room_type_id: match.id,
      quantity: qty,
      adults: Math.max(1, Math.round(Number(item.adults || defaultAdults || 1))),
      children: Math.max(0, Math.round(Number(item.children ?? defaultChildren ?? 0))),
    });
  }

  if (totalRooms > avail.maxRoomsPerBooking) {
    const err = new Error(
      `Online reservations are limited to ${avail.maxRoomsPerBooking} rooms. For group bookings (${totalRooms} rooms), please call Front Desk on +234 915 311 1592.`
    );
    err.httpStatus = 400;
    throw err;
  }

  return resolved;
}

export async function createHosilaReservation(env, input) {
  const guestName = sanitizeText(input.guestName || input.guest_name || '', 160);
  const guestEmail = sanitizeText(input.guestEmail || input.guest_email || '', 160).toLowerCase();
  const guestPhone = sanitizeText(input.guestPhone || input.guest_phone || '', 50);
  const checkIn = sanitizeText(input.checkIn || input.check_in_date || '', 20);
  const checkOut = sanitizeText(input.checkOut || input.check_out_date || '', 20);
  const specialRequests = sanitizeText(input.specialRequests || input.special_requests || '', 500) || null;
  const adults = Math.max(1, Math.round(Number(input.adults ?? input.numGuests ?? 1)));
  const children = Math.max(0, Math.round(Number(input.children ?? 0)));

  const items = Array.isArray(input.items) && input.items.length
    ? input.items
    : Array.isArray(input.rooms) && input.rooms.length
      ? input.rooms
      : input.roomTypeId || input.room_type_id
        ? [{ roomTypeId: input.roomTypeId || input.room_type_id, quantity: input.quantity || 1 }]
        : [];

  if (!items.length) {
    const err = new Error('At least one room selection is required.');
    err.httpStatus = 400;
    throw err;
  }

  const resolvedRooms = await resolveItemsToHosilaRooms(env, items, checkIn, checkOut, adults, children);

  const payload = {
    guest_name: guestName,
    guest_phone: guestPhone,
    guest_email: guestEmail,
    check_in_date: checkIn,
    check_out_date: checkOut,
    special_requests: specialRequests,
  };

  if (resolvedRooms.length === 1) {
    payload.room_type_id = resolvedRooms[0].room_type_id;
    payload.quantity = resolvedRooms[0].quantity;
    payload.adults = adults;
    payload.children = children;
  } else {
    payload.rooms = resolvedRooms;
  }

  const applyCreditVal = input.applyCredit ?? input.apply_credit;
  if (typeof applyCreditVal === 'boolean') {
    payload.apply_credit = applyCreditVal;
  }
  const creditAmountVal = input.creditAmount ?? input.credit_amount;
  if (creditAmountVal != null && Number.isFinite(Number(creditAmountVal)) && Number(creditAmountVal) > 0) {
    payload.credit_amount = Number(creditAmountVal);
  }

  const raw = await hosilaFetch(env, '/reservations', {
    method: 'POST',
    body: payload,
  });

  // Enrich response with submitted guest & date fields since POST /reservations returns compact summary
  return normalizeHosilaReservation({
    ...raw,
    guest_name: raw.guest_name || guestName,
    guest_email: raw.guest_email || guestEmail,
    guest_phone: raw.guest_phone || guestPhone,
    check_in_date: raw.check_in_date || checkIn,
    check_out_date: raw.check_out_date || checkOut,
    adults: raw.adults ?? adults,
    children: raw.children ?? children,
    special_requests: raw.special_requests ?? (specialRequests || ''),
    deposit_paid: raw.deposit_paid ?? 0,
    credit_applied: raw.credit_applied ?? 0,
    balance_due: raw.balance_due ?? Math.max(0, Number(raw.quoted_total || 0) - Number(raw.credit_applied || 0)),
  });
}

export function splitVerificationParam(verification) {
  const val = sanitizeText(String(verification || ''), 160);
  if (!val) return {};
  if (val.includes('@')) return { email: val.toLowerCase() };
  return { phone: val };
}

export async function lookupHosilaReservation(env, referenceNumber, { email, phone, verification } = {}) {
  const ref = sanitizeText(referenceNumber, 40).toUpperCase();
  if (!ref) {
    const err = new Error('Booking reference number is required.');
    err.httpStatus = 400;
    throw err;
  }

  const split = verification ? splitVerificationParam(verification) : {};
  const finalEmail = sanitizeText(email || split.email || '', 160).toLowerCase();
  const finalPhone = sanitizeText(phone || split.phone || '', 50);

  if (!finalEmail && !finalPhone) {
    const err = new Error('Guest email or phone number is required to look up a reservation.');
    err.httpStatus = 400;
    throw err;
  }

  const qs = new URLSearchParams();
  if (finalEmail) qs.set('email', finalEmail);
  else qs.set('phone', finalPhone);

  const raw = await hosilaFetch(env, `/reservations/${encodeURIComponent(ref)}?${qs.toString()}`, {
    method: 'GET',
  });
  return normalizeHosilaReservation(raw);
}

export async function modifyHosilaReservation(env, referenceNumber, input = {}) {
  const ref = sanitizeText(referenceNumber, 40).toUpperCase();
  if (!ref) {
    const err = new Error('Booking reference number is required.');
    err.httpStatus = 400;
    throw err;
  }

  const split = input.verification ? splitVerificationParam(input.verification) : {};
  const email = sanitizeText(input.email || split.email || '', 160).toLowerCase();
  const phone = sanitizeText(input.phone || split.phone || '', 50);
  if (!email && !phone) {
    const err = new Error('Guest email or phone number is required to modify a reservation.');
    err.httpStatus = 400;
    throw err;
  }

  const body = {};
  if (email) body.email = email;
  else body.phone = phone;

  const checkIn = input.checkIn || input.check_in_date;
  const checkOut = input.checkOut || input.check_out_date;
  if (checkIn) body.check_in_date = sanitizeText(checkIn, 20);
  if (checkOut) body.check_out_date = sanitizeText(checkOut, 20);
  if (input.adults != null) body.adults = Math.max(1, Math.round(Number(input.adults)));
  if (input.children != null) body.children = Math.max(0, Math.round(Number(input.children)));
  if (input.specialRequests !== undefined || input.special_requests !== undefined) {
    body.special_requests = sanitizeText(input.specialRequests ?? input.special_requests ?? '', 500);
  }

  const rawItems = Array.isArray(input.items) && input.items.length
    ? input.items
    : Array.isArray(input.rooms) && input.rooms.length
      ? input.rooms
      : null;

  if (rawItems) {
    // Use updated dates if supplied, else look up current reservation dates to resolve room UUIDs
    let resolveIn = body.check_in_date;
    let resolveOut = body.check_out_date;
    if (!resolveIn || !resolveOut) {
      const current = await lookupHosilaReservation(env, ref, { email, phone });
      resolveIn = resolveIn || current.checkInDate;
      resolveOut = resolveOut || current.checkOutDate;
    }
    const resolvedRooms = await resolveItemsToHosilaRooms(
      env,
      rawItems,
      resolveIn,
      resolveOut,
      body.adults || 1,
      body.children || 0
    );
    body.rooms = resolvedRooms;
  }

  const raw = await hosilaFetch(env, `/reservations/${encodeURIComponent(ref)}`, {
    method: 'PATCH',
    body,
  });
  return normalizeHosilaReservation(raw);
}

export async function cancelHosilaReservation(env, referenceNumber, { email, phone, verification, reason } = {}) {
  const ref = sanitizeText(referenceNumber, 40).toUpperCase();
  if (!ref) {
    const err = new Error('Booking reference number is required.');
    err.httpStatus = 400;
    throw err;
  }

  const split = verification ? splitVerificationParam(verification) : {};
  const finalEmail = sanitizeText(email || split.email || '', 160).toLowerCase();
  const finalPhone = sanitizeText(phone || split.phone || '', 50);
  if (!finalEmail && !finalPhone) {
    const err = new Error('Guest email or phone number is required to cancel a reservation.');
    err.httpStatus = 400;
    throw err;
  }

  const body = {};
  if (finalEmail) body.email = finalEmail;
  else body.phone = finalPhone;
  if (reason) body.reason = sanitizeText(reason, 300);

  return hosilaFetch(env, `/reservations/${encodeURIComponent(ref)}/cancel`, {
    method: 'POST',
    body,
  });
}

export async function listHosilaGateways(env) {
  const data = await hosilaFetch(env, '/gateways', { method: 'GET' });
  return {
    hotelName: data.hotel_name || 'De Palms Hotel',
    currency: data.currency || 'NGN',
    gateways: Array.isArray(data.gateways) ? data.gateways : [],
  };
}

export async function initiateHosilaPayment(env, referenceNumber, { provider = null, amount = null, returnUrl = null } = {}) {
  const ref = sanitizeText(referenceNumber, 40).toUpperCase();
  if (!ref) {
    const err = new Error('Booking reference number is required.');
    err.httpStatus = 400;
    throw err;
  }

  const body = {};
  if (provider) body.provider = sanitizeText(provider, 40).toLowerCase();
  if (amount != null && Number.isFinite(Number(amount)) && Number(amount) > 0) {
    body.amount = Number(amount);
  }
  if (returnUrl && typeof returnUrl === 'string' && returnUrl.startsWith('https://')) {
    body.return_url = returnUrl;
  }

  const data = await hosilaFetch(env, `/reservations/${encodeURIComponent(ref)}/pay`, {
    method: 'POST',
    body,
  });

  return {
    bookingReference: ref,
    provider: data.provider || 'globalpay',
    providerLabel: data.provider_label || 'Online Payment',
    mode: data.mode || 'live',
    isMock: Boolean(data.is_mock),
    merchantTxnRef: data.merchant_txn_ref || '',
    providerTxnRef: data.provider_txn_ref || '',
    checkoutUrl: data.checkout_url || '',
    amount: Number(data.amount || 0),
    formattedAmount: formatNaira(data.amount || 0),
    currency: data.currency || 'NGN',
  };
}

export async function getHosilaPaymentStatus(env, payRef) {
  const cleanRef = sanitizeText(payRef, 100);
  if (!cleanRef) {
    const err = new Error('Payment reference is required.');
    err.httpStatus = 400;
    throw err;
  }

  const data = await hosilaFetch(env, `/payments/${encodeURIComponent(cleanRef)}/status`, {
    method: 'GET',
  });

  const res = data.reservation || null;
  const totalAmount = Number(res?.quoted_total || data.amount_paid || 0);
  const depositPaid = Number(res?.deposit_paid ?? (data.status === 'successful' ? data.amount_paid : 0));
  const balanceDue = Math.max(0, totalAmount - depositPaid);

  return {
    status: String(data.status || 'pending').toLowerCase(),
    alreadySettled: Boolean(data.already_settled),
    provider: data.provider || '',
    merchantTxnRef: data.merchant_txn_ref || cleanRef,
    receiptNumber: data.receipt_number || null,
    amountPaid: Number(data.amount_paid || 0),
    formattedAmountPaid: formatNaira(data.amount_paid || 0),
    currency: data.currency || 'NGN',
    paymentPurpose: data.payment_purpose || 'reservation',
    returnUrl: data.return_url || null,
    reservation: res
      ? {
          bookingReference: res.reference_number || '',
          status: String(res.status || 'pending_payment').toLowerCase(),
          totalAmount,
          formattedTotalAmount: formatNaira(totalAmount),
          amountPaid: depositPaid,
          formattedAmountPaid: formatNaira(depositPaid),
          balanceRemaining: balanceDue,
          formattedBalanceRemaining: formatNaira(balanceDue),
        }
      : null,
  };
}
