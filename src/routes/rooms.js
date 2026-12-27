import { getCachedHosilaRooms, getHosilaAvailability } from '../services/hosila.js';
import { errorJson, json, readJsonBody } from '../utils/http.js';

export async function handleRoomsRoute(request, env, pathname) {
  if (pathname === '/api/rooms' && request.method === 'GET') {
    try {
      const rooms = await getCachedHosilaRooms(env);
      return json({ rooms: rooms.filter((r) => r.slug !== 'mini-deluxe') });
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 502, 'HOSILA_ROOMS_ERROR');
    }
  }

  if (pathname === '/api/rooms/prices' && request.method === 'GET') {
    try {
      const rooms = await getCachedHosilaRooms(env);
      return json({
        currency: 'NGN',
        rooms: rooms.map((r) => ({
          id: r.id,
          slug: r.slug,
          name: r.name,
          isActive: r.slug !== 'mini-deluxe',
          normalRate: r.normalRate,
          discountRate: r.discountRate,
          activeRateType: r.activeRateType,
          effectiveRate: r.effectiveRate,
          formattedNormalRate: r.formattedNormalRate,
          formattedDiscountRate: r.formattedDiscountRate,
          formattedEffectiveRate: r.formattedEffectiveRate,
          maxOccupancy: r.maxOccupancy,
          availableRooms: r.availableRooms,
          breakfastIncluded: r.breakfastIncluded,
        })),
      });
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 502, 'HOSILA_PRICES_ERROR');
    }
  }

  if (pathname === '/api/rooms/availability' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    try {
      const result = await getHosilaAvailability(env, body.checkIn, body.checkOut);
      return json(result);
    } catch (err) {
      return errorJson(err.message, err.httpStatus || 400, 'AVAILABILITY_ERROR');
    }
  }

  return null;
}
