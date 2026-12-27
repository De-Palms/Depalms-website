import {
  getHosilaPaymentStatus,
  initiateHosilaPayment,
  listHosilaGateways,
} from '../services/hosila.js';
import { errorJson, json, readJsonBody, sanitizeText } from '../utils/http.js';

function getReturnUrl(request, env) {
  const origin = new URL(request.url).origin;
  const base = origin.startsWith('https://')
    ? origin
    : (env.APP_BASE_URL || 'https://depalmshotel.com').replace(/\/+$/, '');
  return `${base}/payment-return.html`;
}

export async function handlePaymentsRoute(request, env, pathname) {
  if (pathname === '/api/payments/gateways' && request.method === 'GET') {
    try {
      const data = await listHosilaGateways(env);
      return json(data);
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 502, 'GATEWAYS_ERROR');
    }
  }

  if (pathname === '/api/payments/create-link' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    const ref = sanitizeText(body.bookingReference || body.reference || '', 40).toUpperCase();
    if (!ref) return errorJson('bookingReference is required.', 400);

    try {
      let provider = body.provider ? sanitizeText(body.provider, 40).toLowerCase() : null;
      if (!provider) {
        const gw = await listHosilaGateways(env);
        const def = gw.gateways.find((g) => g.is_default) || gw.gateways[0];
        provider = def?.provider || null;
      }

      const paymentLink = await initiateHosilaPayment(env, ref, {
        provider,
        amount: body.amount != null ? Number(body.amount) : null,
        returnUrl: getReturnUrl(request, env),
      });
      return json({ paymentLink });
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 400, 'PAYMENT_LINK_ERROR');
    }
  }

  const statusMatch = pathname.match(/^\/api\/payments\/([A-Za-z0-9_-]+)\/status$/);
  if (statusMatch && request.method === 'GET') {
    try {
      const status = await getHosilaPaymentStatus(env, statusMatch[1]);
      return json(status);
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 404, 'PAYMENT_STATUS_ERROR');
    }
  }

  return null;
}
