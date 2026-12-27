import { runConciergeTurn } from '../services/gemini.js';
import { getCachedHosilaRooms } from '../services/hosila.js';
import { errorJson, json, readJsonBody, sanitizeText } from '../utils/http.js';

export async function handleChatRoute(request, env, pathname) {
  if ((pathname !== '/api/chat/message' && pathname !== '/api/chat') || request.method !== 'POST') {
    return null;
  }

  const body = await readJsonBody(request);
  if (!body) return errorJson('Invalid JSON payload.', 400);

  const userText = sanitizeText(body.message || '', 2000);
  if (!userText) {
    return errorJson('Message content is required.', 400, 'EMPTY_MESSAGE');
  }

  const historyMessages = Array.isArray(body.history) ? body.history.slice(-14) : [];
  const activeReservation = body.context?.activeReservation || null;
  const lastPayRef = sanitizeText(body.context?.lastPayRef || '', 100) || null;
  const guestProfile = body.context?.guestProfile || null;
  const requestOrigin = new URL(request.url).origin;

  const cachedRooms = await getCachedHosilaRooms(env).catch(() => []);
  const wantsStream =
    Boolean(body.stream) ||
    (request.headers.get('accept') || '').toLowerCase().includes('text/event-stream');

  if (wantsStream) {
    const encoder = new TextEncoder();
    const readable = new ReadableStream({
      async start(controller) {
        const sendSse = (event, dataObj) => {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(dataObj)}\n\n`));
        };

        try {
          const result = await runConciergeTurn({
            env,
            historyMessages,
            userText,
            activeReservation,
            lastPayRef,
            guestProfile,
            requestOrigin,
            cachedRooms,
            onTextDelta: (deltaText) => {
              sendSse('delta', { text: deltaText });
            },
          });

          sendSse('done', {
            reply: result.reply,
            cards: result.cards,
            reservation: result.reservation,
            lastPayRef: result.lastPayRef,
            guestProfile: result.guestProfile,
            modelUsed: result.modelUsed,
            aiUnavailable: false,
          });
        } catch (err) {
          console.warn('[Chat AI Fallback Activated]', err.code || err.message);
          const fallbackReply = activeReservation
            ? `Our AI concierge is temporarily unavailable, but your reservation (${activeReservation.bookingReference}) is saved in our system. Use the guided controls below to review your booking, pay, or check status.`
            : 'Our AI concierge is temporarily unavailable due to high demand. Use the guided booking controls below to check live availability and complete your reservation directly.';

          const fallbackCards = activeReservation
            ? [{ type: 'reservation', reservation: activeReservation }]
            : [];

          sendSse('done', {
            reply: fallbackReply,
            aiUnavailable: true,
            aiErrorCode: err.code || 'AI_UNAVAILABLE',
            cards: fallbackCards,
            reservation: activeReservation,
            lastPayRef,
            rooms: cachedRooms.filter((r) => r.slug !== 'mini-deluxe'),
          });
        } finally {
          controller.close();
        }
      },
    });

    return new Response(readable, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
      },
    });
  }

  try {
    const result = await runConciergeTurn({
      env,
      historyMessages,
      userText,
      activeReservation,
      lastPayRef,
      guestProfile,
      requestOrigin,
      cachedRooms,
    });

    return json({
      reply: result.reply,
      cards: result.cards,
      reservation: result.reservation,
      lastPayRef: result.lastPayRef,
      guestProfile: result.guestProfile,
      modelUsed: result.modelUsed,
      aiUnavailable: false,
    });
  } catch (err) {
    console.warn('[Chat AI Fallback Activated]', err.code || err.message);
    const fallbackReply = activeReservation
      ? `Our AI concierge is temporarily unavailable, but your reservation (${activeReservation.bookingReference}) is saved in our system. Use the guided controls below to review your booking, pay, or check status.`
      : 'Our AI concierge is temporarily unavailable due to high demand. Use the guided booking controls below to check live availability and complete your reservation directly.';

    const fallbackCards = activeReservation
      ? [{ type: 'reservation', reservation: activeReservation }]
      : [];

    return json({
      reply: fallbackReply,
      aiUnavailable: true,
      aiErrorCode: err.code || 'AI_UNAVAILABLE',
      cards: fallbackCards,
      reservation: activeReservation,
      lastPayRef,
      rooms: cachedRooms.filter((r) => r.slug !== 'mini-deluxe'),
    });
  }
}
