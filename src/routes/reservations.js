import {
  buildHosilaQuote,
  cancelHosilaReservation,
  createHosilaReservation,
  initiateHosilaPayment,
  listHosilaGateways,
  lookupHosilaGuest,
  lookupHosilaReservation,
  modifyHosilaReservation,
} from '../services/hosila.js';
import { errorJson, json, readJsonBody } from '../utils/http.js';

function getReturnUrl(request, env) {
  const origin = new URL(request.url).origin;
  const base = origin.startsWith('https://')
    ? origin
    : (env.APP_BASE_URL || 'https://depalmshotel.com').replace(/\/+$/, '');
  return `${base}/payment-return`;
}

export async function handleReservationsRoute(request, env, pathname) {
  if (pathname === '/api/guests/lookup' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    try {
      const guest = await lookupHosilaGuest(env, {
        email: body.email,
        phone: body.phone,
      });
      return json({ guest });
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 400, 'GUEST_LOOKUP_ERROR');
    }
  }

  if (pathname === '/api/reservations/quote' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    try {
      const quote = await buildHosilaQuote(env, body.items, body.checkIn, body.checkOut);
      return json({ quote });
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 400, 'QUOTE_ERROR');
    }
  }

  if (pathname === '/api/reservations' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    try {
      const reservation = await createHosilaReservation(env, body);
      let paymentLink = null;
      if (body.createPaymentLink && reservation.paymentRequired !== false) {
        let provider = body.provider || null;
        if (!provider) {
          const gw = await listHosilaGateways(env);
          const def = gw.gateways.find((g) => g.is_default) || gw.gateways[0];
          provider = def?.provider || null;
        }
        if (provider) {
          paymentLink = await initiateHosilaPayment(env, reservation.bookingReference, {
            provider,
            returnUrl: getReturnUrl(request, env),
          });
          reservation.latestPayment = {
            merchantTxnRef: paymentLink.merchantTxnRef,
            checkoutUrl: paymentLink.checkoutUrl,
            provider: paymentLink.provider,
            providerLabel: paymentLink.providerLabel,
          };
        }
      }
      return json({ reservation, paymentLink }, 201);
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 400, 'RESERVATION_ERROR');
    }
  }

  const cancelMatch = pathname.match(/^\/api\/reservations\/([A-Za-z0-9-]+)\/cancel$/);
  if (cancelMatch && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    try {
      const result = await cancelHosilaReservation(env, cancelMatch[1], {
        email: body.email,
        phone: body.phone,
        verification: body.verification,
        reason: body.reason,
      });
      return json(result);
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 400, 'CANCEL_ERROR');
    }
  }

  const singleMatch = pathname.match(/^\/api\/reservations\/([A-Za-z0-9-]+)$/);
  if (singleMatch && request.method === 'GET') {
    const url = new URL(request.url);
    const email = url.searchParams.get('email') || '';
    const phone = url.searchParams.get('phone') || '';
    const verification = url.searchParams.get('verification') || '';

    try {
      const reservation = await lookupHosilaReservation(env, singleMatch[1], {
        email,
        phone,
        verification,
      });
      return json({ reservation });
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 404, 'LOOKUP_ERROR');
    }
  }

  if (singleMatch && request.method === 'PATCH') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    try {
      const reservation = await modifyHosilaReservation(env, singleMatch[1], body);
      return json({ reservation });
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 400, 'MODIFY_ERROR');
    }
  }

  return null;
}
