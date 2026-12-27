import { handleRoomsRoute } from '../../src/routes/rooms.js';
import { handleChatRoute } from '../../src/routes/chat.js';
import { handleReservationsRoute } from '../../src/routes/reservations.js';
import { handlePaymentsRoute } from '../../src/routes/payments.js';
import { pingHosila } from '../../src/services/hosila.js';
import { checkRateLimit, withSecurityHeaders } from '../../src/middleware/security.js';
import { errorJson, json } from '../../src/utils/http.js';

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === '/api/health' && request.method === 'GET') {
    let hosila = { connected: false };
    try {
      const ping = await pingHosila(env);
      hosila = {
        connected: Boolean(ping?.connected),
        hotelName: ping?.hotel_name || 'De Palms Hotel',
        currency: ping?.currency || 'NGN',
      };
    } catch (err) {
      hosila = { connected: false, error: err.message };
    }

    return withSecurityHeaders(
      json({
        ok: true,
        service: 'depalms-hotel-pages',
        hosila,
        hasGeminiKey: Boolean(env.GEMINI_API_KEY),
        timestamp: new Date().toISOString(),
      }),
      pathname
    );
  }

  const rateLimited = checkRateLimit(request, pathname);
  if (rateLimited) return withSecurityHeaders(rateLimited, pathname);

  try {
    const res =
      (await handleRoomsRoute(request, env, pathname)) ||
      (await handleChatRoute(request, env, pathname)) ||
      (await handleReservationsRoute(request, env, pathname)) ||
      (await handlePaymentsRoute(request, env, pathname));

    if (res) return withSecurityHeaders(res, pathname);
    return withSecurityHeaders(errorJson('API endpoint not found.', 404, 'NOT_FOUND'), pathname);
  } catch (err) {
    console.error('[Pages API Error]', pathname, err);
    return withSecurityHeaders(errorJson('Internal server error.', 500, 'INTERNAL_ERROR'), pathname);
  }
}
