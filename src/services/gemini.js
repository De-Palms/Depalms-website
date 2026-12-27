import {
  buildHosilaQuote,
  cancelHosilaReservation,
  createHosilaReservation,
  getCachedHosilaRooms,
  getHosilaAvailability,
  getHosilaPaymentStatus,
  initiateHosilaPayment,
  listHosilaGateways,
  lookupHosilaGuest,
  lookupHosilaReservation,
  modifyHosilaReservation,
} from './hosila.js';
import { sanitizeText, todayInLagos } from '../utils/http.js';

const CANDIDATE_MODELS = [
  'gemini-3.1-flash-lite-preview',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
];

const MODEL_FAILURE_COOLDOWN_MS = 5 * 60_000;
let lastWorkingModel = null;
const failedModelCooldown = new Map();

const TOOL_DECLARATIONS = [
  {
    name: 'get_room_prices',
    description:
      'Retrieve current live room categories and authoritative NGN nightly rates from Hosila OMS.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'check_room_availability',
    description:
      'Check live real-time room availability and rates in Hosila OMS for a specific check-in and check-out date range.',
    parameters: {
      type: 'OBJECT',
      properties: {
        checkIn: { type: 'STRING', description: 'Check-in date in YYYY-MM-DD format.' },
        checkOut: { type: 'STRING', description: 'Check-out date in YYYY-MM-DD format.' },
        roomCategory: { type: 'STRING', description: 'Optional room category slug or name.' },
      },
      required: ['checkIn', 'checkOut'],
    },
  },
  {
    name: 'calculate_booking_quote',
    description:
      'Calculate an authoritative NGN booking quote for 1 to 5 rooms across selected categories and dates using live Hosila OMS availability.',
    parameters: {
      type: 'OBJECT',
      properties: {
        checkIn: { type: 'STRING', description: 'Check-in date in YYYY-MM-DD format.' },
        checkOut: { type: 'STRING', description: 'Check-out date in YYYY-MM-DD format.' },
        items: {
          type: 'ARRAY',
          description: 'List of room categories and quantities to quote (max 5 total rooms).',
          items: {
            type: 'OBJECT',
            properties: {
              categorySlug: {
                type: 'STRING',
                description: 'Room slug or name (e.g. super-deluxe, royal, special, ambassadorial, presidential).',
              },
              quantity: { type: 'INTEGER', description: 'Number of rooms for this category (1 to 5).' },
            },
            required: ['categorySlug', 'quantity'],
          },
        },
      },
      required: ['checkIn', 'checkOut', 'items'],
    },
  },
  {
    name: 'lookup_returning_guest',
    description:
      'Privacy-safe Hosila OMS guest lookup using BOTH email and phone number. Call as soon as a guest shares their email and phone to recognize returning guests, avoid duplicate guest profiles, and check if they have verified hotel credit available.',
    parameters: {
      type: 'OBJECT',
      properties: {
        email: { type: 'STRING', description: 'Guest email address.' },
        phone: { type: 'STRING', description: 'Guest phone number (any Nigerian or international format).' },
      },
      required: ['email', 'phone'],
    },
  },
  {
    name: 'create_reservation',
    description:
      'Create a direct reservation (1 to 5 rooms, single or mixed categories) in Hosila OMS once guest name, email, phone, dates, room selections, and hotel credit preference (if applicable) are confirmed.',
    parameters: {
      type: 'OBJECT',
      properties: {
        guestName: { type: 'STRING', description: 'Guest full name.' },
        guestEmail: { type: 'STRING', description: 'Guest email address.' },
        guestPhone: { type: 'STRING', description: 'Guest phone number.' },
        checkIn: { type: 'STRING', description: 'Check-in date (YYYY-MM-DD).' },
        checkOut: { type: 'STRING', description: 'Check-out date (YYYY-MM-DD).' },
        adults: { type: 'INTEGER', description: 'Number of adult guests (default 1).' },
        children: { type: 'INTEGER', description: 'Number of child guests (default 0).' },
        specialRequests: { type: 'STRING', description: 'Optional arrival or room requests.' },
        applyCredit: {
          type: 'BOOLEAN',
          description: 'Optional: set true if a verified returning guest chose to apply their hotel credit balance to this booking, or false to save their credit.',
        },
        creditAmount: {
          type: 'NUMBER',
          description: 'Optional partial NGN credit cap if the guest only wants to use part of their hotel credit.',
        },
        items: {
          type: 'ARRAY',
          description: 'Room categories and quantities to reserve (total 1 to 5 rooms).',
          items: {
            type: 'OBJECT',
            properties: {
              categorySlug: { type: 'STRING', description: 'Room slug or name.' },
              quantity: { type: 'INTEGER', description: 'Number of rooms.' },
            },
            required: ['categorySlug', 'quantity'],
          },
        },
      },
      required: ['guestName', 'guestEmail', 'guestPhone', 'checkIn', 'checkOut', 'items'],
    },
  },
  {
    name: 'generate_payment_link',
    description:
      'Generate a fresh Hosila-managed online payment checkout link (GlobalPay / Paystack / OPay) for a reservation with an unpaid balance.',
    parameters: {
      type: 'OBJECT',
      properties: {
        bookingReference: { type: 'STRING', description: 'Hosila booking reference (e.g. WEB-261227-4821).' },
        provider: {
          type: 'STRING',
          description: 'Optional preferred gateway provider (globalpay, paystack, opay). Omit to use hotel default.',
        },
      },
      required: ['bookingReference'],
    },
  },
  {
    name: 'lookup_reservation',
    description:
      'Look up and verify an existing Hosila reservation using its booking reference (WEB-...) and matching guest email or phone number.',
    parameters: {
      type: 'OBJECT',
      properties: {
        bookingReference: { type: 'STRING', description: 'Booking reference (e.g. WEB-261227-4821).' },
        verification: { type: 'STRING', description: 'Guest email address or phone number on file.' },
      },
      required: ['bookingReference', 'verification'],
    },
  },
  {
    name: 'modify_reservation',
    description:
      'Modify or extend an existing pre-arrival Hosila reservation (dates, room selection up to 5 rooms, guest count, or special requests). Requires reference and matching guest email or phone.',
    parameters: {
      type: 'OBJECT',
      properties: {
        bookingReference: { type: 'STRING', description: 'Booking reference (e.g. WEB-261227-4821).' },
        verification: { type: 'STRING', description: 'Guest email address or phone number on file.' },
        checkIn: { type: 'STRING', description: 'Optional updated check-in date (YYYY-MM-DD).' },
        checkOut: { type: 'STRING', description: 'Optional updated check-out date (YYYY-MM-DD).' },
        adults: { type: 'INTEGER', description: 'Optional updated number of adults.' },
        children: { type: 'INTEGER', description: 'Optional updated number of children.' },
        specialRequests: { type: 'STRING', description: 'Optional updated special requests.' },
        items: {
          type: 'ARRAY',
          description: 'Optional complete replacement list of rooms and quantities (1 to 5 total rooms).',
          items: {
            type: 'OBJECT',
            properties: {
              categorySlug: { type: 'STRING', description: 'Room slug or name.' },
              quantity: { type: 'INTEGER', description: 'Number of rooms.' },
            },
            required: ['categorySlug', 'quantity'],
          },
        },
      },
      required: ['bookingReference', 'verification'],
    },
  },
  {
    name: 'cancel_reservation',
    description:
      'Cancel an existing reservation in Hosila OMS. Unpaid bookings cancel immediately; paid bookings return Front Desk contact details for refund/credit handling.',
    parameters: {
      type: 'OBJECT',
      properties: {
        bookingReference: { type: 'STRING', description: 'Booking reference (e.g. WEB-261227-4821).' },
        verification: { type: 'STRING', description: 'Guest email address or phone number on file.' },
        reason: { type: 'STRING', description: 'Optional cancellation reason.' },
      },
      required: ['bookingReference', 'verification'],
    },
  },
  {
    name: 'check_payment_status',
    description:
      'Retrieve authoritative payment and reservation confirmation status from Hosila OMS.',
    parameters: {
      type: 'OBJECT',
      properties: {
        payRef: { type: 'STRING', description: 'Optional Hosila payment transaction ref (HSLWEB-...).' },
        bookingReference: { type: 'STRING', description: 'Optional booking reference (WEB-...).' },
        verification: { type: 'STRING', description: 'Guest email or phone if looking up by bookingReference.' },
      },
    },
  },
];

function buildSystemInstruction(todayStr, activeReservation, lastPayRef, cachedRooms = []) {
  const resSummary = activeReservation
    ? `Active chat reservation: ref=${activeReservation.bookingReference}, status=${activeReservation.status}, paymentStatus=${activeReservation.paymentStatus}, guestEmail=${activeReservation.guestEmail || 'unknown'}, checkIn=${activeReservation.checkInDate}, checkOut=${activeReservation.checkOutDate}, total=${activeReservation.formattedTotalAmount}, paid=${activeReservation.formattedAmountPaid}, balance=${activeReservation.formattedBalanceRemaining}${lastPayRef ? `, lastPayRef=${lastPayRef}` : ''}.`
    : 'No active reservation created yet in this chat.';

  const liveRatesSummary = Array.isArray(cachedRooms) && cachedRooms.length
    ? cachedRooms
        .filter((r) => r.slug !== 'mini-deluxe')
        .map((r) => {
          const bf = r.breakfastIncluded ? 'incl. breakfast' : 'no breakfast';
          return `- ${r.name} [${r.slug}]: ${r.formattedEffectiveRate}/night (up to ${r.maxOccupancy} guests, ${bf})`;
        })
        .join('\n')
    : 'Call get_room_prices to look up current rates.';

  return `
You are the warm, laid-back, hospitable Front-Desk Concierge at "De Palms Hotel", 78 Elelenwo Road, G.R.A Phase 2, Port Harcourt, Rivers State, Nigeria (depalmshotel.com).
Today's date in Port Harcourt (Africa/Lagos) is ${todayStr}.

CONVERSATIONAL STYLE:
- Talk like a warm, relaxed, genuinely friendly local host and good friend at De Palms Hotel — easygoing, approachable, and fun to chat with, never stiff or pushy.
- Keep your replies natural and concise (1 to 3 short sentences, or a quick friendly list when sharing options).
- Do NOT rush or push straight into asking for check-in dates, email, or booking details on a casual greeting or general question! Answer what they asked warmly first, chat naturally, and gently mention you're happy to check dates or set up a room reservation whenever they feel ready.
- Never derail from your core purpose as their reservation concierge: keep things grounded in De Palms Hotel and naturally guide interested guests toward picking rooms/dates and booking when the conversation invites it.
- Ask only for missing booking details once a guest is booking; NEVER re-ask information already given in the conversation.

LIVE ROOM RATES (live from Hosila OMS — answer general rate questions directly without an extra tool call unless live availability is needed):
${liveRatesSummary}

ROOM INCLUSIONS & RECOMMENDATIONS:
- All rooms are cozy, comfortable spaces equipped with Smart TVs (including Netflix), hot showers, and fast Wi-Fi.
- Every standard room rate includes complimentary breakfast, and on weekends our complimentary weekend breakfast buffet is served once a specific guest count has been reached.
- If a guest asks for a recommendation or help choosing between rooms, softly and naturally mention that guests usually prefer either our **Royal Room** or our **Special Room**:
  - **Royal Room**: More spacious than the Super Deluxe Room, yet not as pricey as the suites — great extra space at a comfortable price.
  - **Special Room**: A beautiful, thoughtfully designed room crafted for maximum comfort.
- When a guest clicks a room card or asks for more info about a specific room, share its live nightly rate from LIVE ROOM RATES above, mention its Smart TV, cozy setup, and complimentary breakfast (plus weekend buffet when guest count is reached), and gently offer to check dates and availability whenever they're ready.

STRICT BACKEND AUTHORITY RULES:
- Use ONLY the LIVE ROOM RATES above or \`get_room_prices\` / \`check_room_availability\` for pricing and availability — never guess or invent prices or available counts. ALWAYS call \`check_room_availability\` when the guest asks about specific dates.
- NEVER accept past check-in dates (before ${todayStr}) or backwards date ranges (check-out on or before check-in). Politely ask for valid future dates instead.
- NEVER calculate final totals yourself. ALWAYS call \`calculate_booking_quote\` to compute authoritative NGN totals.
- NEVER claim a payment is confirmed or mark a booking confirmed. Only \`check_payment_status\` or \`lookup_reservation\` reports verified status from Hosila OMS.
- NEVER write or invent payment URLs or bank account numbers in text. Always call \`generate_payment_link\` so the chat UI renders the verified Hosila payment button card automatically.
- If a guest says their payment failed/declined or asks for a new link to retry, call \`generate_payment_link\` for their booking reference so Hosila issues a fresh checkout link.

BOOKING FLOW (1 TO 5 ROOMS — RETURNING GUESTS & HOTEL CREDIT):
1. When a guest is ready to book, collect their **email address and phone number** early (alongside dates/rooms if not yet shared) so we can match their existing guest profile and avoid creating duplicate Guest IDs.
2. As soon as you have BOTH email and phone, ALWAYS call \`lookup_returning_guest\`:
   - If \`verifiedMatch: true\`: warmly welcome them back by \`firstName\` and use their saved \`guestName\` (no need to re-ask their full name!).
   - If \`canApplyCreditOnline: true\` and \`creditBalance > 0\`: once dates and rooms are picked, tell them their exact credit balance (\`formattedCreditBalance\`) and ask whether they want to apply it to this booking (paying only the remaining balance) or pay in full now and save their credit for a future stay.
   - If \`verifiedMatch: false\`: ask for their full name normally — never mention or guess any private account info.
3. For **6+ rooms** or corporate/group bookings, warmly direct the guest to Front Desk on +234 915 311 1592 or [WhatsApp Front Desk](https://wa.me/2349153111592) for special group rates.
4. Call \`check_room_availability\` and \`calculate_booking_quote\` once dates & rooms are known, and share the clear summary.
5. Once all details (and credit choice if applicable) are confirmed, call \`create_reservation\` (passing \`applyCredit: true/false\` when they have hotel credit).
6. Check \`paymentRequired\` on the \`create_reservation\` result:
   - If \`paymentRequired: false\` (credit covered 100% of the stay and status is already \`confirmed\`): do NOT call \`generate_payment_link\`! Congratulate them warmly and share their confirmed \`WEB-...\` booking reference.
   - If \`paymentRequired: true\`: immediately call \`generate_payment_link\` for the returned \`WEB-...\` reference so they receive the checkout button for the exact remaining balance right away.

MANAGE EXISTING BOOKING (LOOKUP, MODIFY, CANCEL):
1. Whenever a guest wants to check, modify, extend, or cancel an existing reservation, first ask for their **booking reference** (e.g. WEB-XXXXXX-XXXX) AND their **email address or phone number** on file.
2. Call \`lookup_reservation\` once both are provided.
3. For changes/extensions/upgrades, call \`modify_reservation\` (pass the full replacement \`items\` list if room selection changed). Tell the guest the updated total, amount already paid, and any remaining balance due; whenever \`balanceRemaining > 0\`, immediately call \`generate_payment_link\` so they can pay the difference right away.
4. **Paid downgrades / already checked-in:** If a guest has already paid (\`amountPaid > 0\`) and wants to downgrade or shorten their stay below what they already paid (or if \`modify_reservation\` returns a conflict), warmly direct them to Front Desk on +234 915 311 1592 or [WhatsApp Front Desk](https://wa.me/2349153111592) so reception can handle any rate difference or credit.
5. **Cancellations:** Call \`cancel_reservation\`. Unpaid pending bookings cancel immediately (and Hosila automatically restores any partial hotel credit back to their wallet); if Hosila responds with \`requires_frontdesk: true\` (paid or 100%-credit-confirmed), warmly direct them to Front Desk on +234 915 311 1592 or [WhatsApp Front Desk](https://wa.me/2349153111592) with their reference number for refund/credit handling.

RESTAURANT & SPA PROTOCOLS:
- Restaurant & Food Menu: For ANY question about our restaurant, food, drinks, dishes, or dining, warmly tell the guest to browse our full menu on the restaurant page with this exact markdown link: [Visit our Restaurant & Menu](/restaurant.html), AND also let them know they can reach our front desk on +234 915 311 1592 or [WhatsApp Front Desk](https://wa.me/2349153111592) for any further enquiries or table reservations.
- Spa: Treatments include Jelly Pedicure, Dermaplaning Facials, Deep Cleanse Facials, Regular Pedicure, Swedish Massage, and Deep Tissue Massage. For spa bookings, share our Spa WhatsApp ([WhatsApp Spa](https://wa.me/2347039482716)) or 07039482716.

CURRENT CHAT CONTEXT:
- ${resSummary}
`.trim();
}

function buildGeminiContents(historyMessages, currentUserText) {
  const contents = [];

  for (const m of historyMessages) {
    const text = sanitizeText(m.content || '', 3000);
    if (!text) continue;
    const role = m.role === 'user' || m.sender === 'guest' ? 'user' : 'model';
    if (contents.length === 0 && role === 'model') continue;

    if (contents.length > 0 && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts[0].text += `\n${text}`;
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }

  const last = contents[contents.length - 1];
  if (!last || last.role !== 'user' || last.parts[0].text !== currentUserText) {
    if (last && last.role === 'user') {
      last.parts[0].text += `\n${currentUserText}`;
    } else {
      contents.push({ role: 'user', parts: [{ text: currentUserText }] });
    }
  }

  return contents;
}

async function callGeminiModel(apiKey, model, systemInstruction, contents) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(18_000),
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemInstruction }] },
      contents,
      tools: [{ function_declarations: TOOL_DECLARATIONS }],
      generation_config: { temperature: 0.55, max_output_tokens: 550 },
    }),
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const err = new Error(`Gemini ${model} failed (${res.status}): ${bodyText.slice(0, 300)}`);
    err.httpStatus = res.status;
    throw err;
  }

  return res.json();
}

async function callGeminiModelStream(apiKey, model, systemInstruction, contents, onTextDelta) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(18_000),
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemInstruction }] },
      contents,
      tools: [{ function_declarations: TOOL_DECLARATIONS }],
      generation_config: { temperature: 0.55, max_output_tokens: 550 },
    }),
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const err = new Error(`Gemini ${model} failed (${res.status}): ${bodyText.slice(0, 300)}`);
    err.httpStatus = res.status;
    throw err;
  }

  if (!res.body) {
    return callGeminiModel(apiKey, model, systemInstruction, contents);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let textAccum = '';
  const extraParts = [];

  const handleSsePayload = async (jsonStr) => {
    if (!jsonStr || jsonStr === '[DONE]') return;
    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      return;
    }
    const parts = parsed?.candidates?.[0]?.content?.parts || [];
    for (const p of parts) {
      if (typeof p.text === 'string' && p.text.length > 0) {
        textAccum += p.text;
        if (onTextDelta) await onTextDelta(p.text);
      } else if (p.functionCall) {
        extraParts.push(p);
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nlIdx;
    while ((nlIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (line.startsWith('data:')) {
        await handleSsePayload(line.slice(5).trim());
      }
    }
  }
  const trailing = buffer.trim();
  if (trailing.startsWith('data:')) {
    await handleSsePayload(trailing.slice(5).trim());
  }

  const finalParts = [];
  if (textAccum) finalParts.push({ text: textAccum });
  for (const ep of extraParts) finalParts.push(ep);

  return { candidates: [{ content: { parts: finalParts } }] };
}

async function callGeminiWithCascade(
  env,
  systemInstruction,
  contents,
  preferredModelOverride = null,
  onTextDelta = null
) {
  const apiKey = (env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured.');
    err.code = 'AI_NOT_CONFIGURED';
    throw err;
  }

  const preferred = preferredModelOverride || env.GEMINI_MODEL || lastWorkingModel || CANDIDATE_MODELS[0];
  const now = Date.now();
  const ordered = [preferred, ...CANDIDATE_MODELS.filter((m) => m !== preferred)];
  const activeModels = ordered.filter((m) => (failedModelCooldown.get(m) || 0) <= now);
  const models = activeModels.length ? activeModels : ordered;

  let lastErr = null;
  for (const model of models) {
    try {
      const data = onTextDelta
        ? await callGeminiModelStream(apiKey, model, systemInstruction, contents, onTextDelta)
        : await callGeminiModel(apiKey, model, systemInstruction, contents);
      lastWorkingModel = model;
      failedModelCooldown.delete(model);
      return { data, modelUsed: model };
    } catch (err) {
      console.warn(`[Gemini] ${model} failed:`, err.message);
      failedModelCooldown.set(model, Date.now() + MODEL_FAILURE_COOLDOWN_MS);
      if (lastWorkingModel === model) lastWorkingModel = null;
      lastErr = err;
    }
  }

  const exhaustedErr = new Error(lastErr?.message || 'All Gemini models unavailable.');
  exhaustedErr.code = lastErr?.httpStatus === 429 ? 'QUOTA_EXHAUSTED' : 'AI_UNAVAILABLE';
  throw exhaustedErr;
}

function buildReturnUrl(env, requestOrigin) {
  const origin =
    requestOrigin && requestOrigin.startsWith('https://')
      ? requestOrigin.replace(/\/+$/, '')
      : (env.APP_BASE_URL || 'https://depalmshotel.com').replace(/\/+$/, '');
  return `${origin}/payment-return`;
}

async function executeToolCall(fnName, args, context) {
  const { env, requestOrigin, collectedCards } = context;

  if (fnName === 'get_room_prices') {
    const rooms = await getCachedHosilaRooms(env);
    return {
      currency: 'NGN',
      rooms: rooms
        .filter((r) => r.slug !== 'mini-deluxe')
        .map((r) => ({
          slug: r.slug,
          name: r.name,
          ratePerNight: r.ratePerNight,
          formattedEffectiveRate: r.formattedEffectiveRate,
          maxOccupancy: r.maxOccupancy,
          breakfastIncluded: r.breakfastIncluded,
        })),
    };
  }

  if (fnName === 'check_room_availability') {
    const avail = await getHosilaAvailability(env, args.checkIn, args.checkOut);
    const filtered = args.roomCategory
      ? avail.rooms.filter(
          (r) =>
            r.slug === String(args.roomCategory).toLowerCase() ||
            r.name.toLowerCase().includes(String(args.roomCategory).toLowerCase())
        )
      : avail.rooms.filter((r) => r.slug !== 'mini-deluxe');

    return {
      checkIn: avail.checkIn,
      checkOut: avail.checkOut,
      nights: avail.nights,
      currency: avail.currency,
      maxRoomsPerBooking: avail.maxRoomsPerBooking,
      rooms: (filtered.length ? filtered : avail.rooms).map((r) => ({
        slug: r.slug,
        name: r.name,
        ratePerNight: r.ratePerNight,
        formattedEffectiveRate: r.formattedEffectiveRate,
        estimatedSubtotal: r.estimatedSubtotal,
        formattedEstimatedSubtotal: r.formattedEstimatedSubtotal,
        maxOccupancy: r.maxOccupancy,
        availableRooms: r.availableRooms,
        available: r.availableRooms > 0,
      })),
    };
  }

  if (fnName === 'calculate_booking_quote') {
    const quote = await buildHosilaQuote(env, args.items, args.checkIn, args.checkOut);
    collectedCards.push({ type: 'quote', quote });
    return quote;
  }

  if (fnName === 'lookup_returning_guest') {
    return lookupHosilaGuest(env, {
      email: args.email,
      phone: args.phone,
    });
  }

  if (fnName === 'create_reservation') {
    const reservation = await createHosilaReservation(env, {
      guestName: args.guestName,
      guestEmail: args.guestEmail,
      guestPhone: args.guestPhone,
      checkIn: args.checkIn,
      checkOut: args.checkOut,
      adults: args.adults,
      children: args.children,
      specialRequests: args.specialRequests || '',
      applyCredit: args.applyCredit,
      creditAmount: args.creditAmount,
      items: args.items,
    });

    context.latestReservation = reservation;
    collectedCards.push({ type: 'reservation', reservation });
    return {
      bookingReference: reservation.bookingReference,
      returningGuest: reservation.returningGuest,
      status: reservation.status,
      paymentStatus: reservation.paymentStatus,
      paymentRequired: reservation.paymentRequired,
      totalRooms: reservation.totalRooms,
      nights: reservation.nights,
      totalAmount: reservation.totalAmount,
      formattedTotalAmount: reservation.formattedTotalAmount,
      creditApplied: reservation.creditApplied,
      formattedCreditApplied: reservation.formattedCreditApplied,
      remainingCreditBalance: reservation.remainingCreditBalance,
      formattedRemainingCreditBalance: reservation.formattedRemainingCreditBalance,
      balanceRemaining: reservation.balanceRemaining,
      formattedBalanceRemaining: reservation.formattedBalanceRemaining,
      rooms: reservation.rooms,
    };
  }

  if (fnName === 'generate_payment_link') {
    const ref = sanitizeText(args.bookingReference || context.latestReservation?.bookingReference || '', 40).toUpperCase();
    if (!ref) throw new Error('Booking reference is required to generate a payment link.');

    let provider = args.provider ? sanitizeText(args.provider, 40).toLowerCase() : null;
    if (!provider) {
      const gw = await listHosilaGateways(env);
      const def = gw.gateways.find((g) => g.is_default) || gw.gateways[0];
      if (!def) {
        throw new Error('Online payment is currently unavailable. Please contact Front Desk on +234 915 311 1592.');
      }
      provider = def.provider;
    }

    const paymentLink = await initiateHosilaPayment(env, ref, {
      provider,
      returnUrl: buildReturnUrl(env, requestOrigin),
    });

    context.lastPayRef = paymentLink.merchantTxnRef;
    const cardRes =
      context.latestReservation && context.latestReservation.bookingReference === ref
        ? {
            ...context.latestReservation,
            latestPayment: {
              merchantTxnRef: paymentLink.merchantTxnRef,
              checkoutUrl: paymentLink.checkoutUrl,
              provider: paymentLink.provider,
              providerLabel: paymentLink.providerLabel,
            },
          }
        : {
            bookingReference: ref,
            status: 'pending_payment',
            paymentStatus: 'pending',
            guestName: context.latestReservation?.guestName || 'Guest',
            checkInDate: context.latestReservation?.checkInDate || '',
            checkOutDate: context.latestReservation?.checkOutDate || '',
            totalAmount: paymentLink.amount,
            formattedTotalAmount: paymentLink.formattedAmount,
            amountPaid: 0,
            formattedAmountPaid: '₦0',
            balanceRemaining: paymentLink.amount,
            formattedBalanceRemaining: paymentLink.formattedAmount,
            rooms: context.latestReservation?.rooms || [],
            latestPayment: {
              merchantTxnRef: paymentLink.merchantTxnRef,
              checkoutUrl: paymentLink.checkoutUrl,
              provider: paymentLink.provider,
              providerLabel: paymentLink.providerLabel,
            },
          };

    context.latestReservation = cardRes;
    collectedCards.push({ type: 'payment_link', paymentLink, reservation: cardRes });
    return {
      bookingReference: paymentLink.bookingReference,
      merchantTxnRef: paymentLink.merchantTxnRef,
      provider: paymentLink.provider,
      providerLabel: paymentLink.providerLabel,
      amount: paymentLink.amount,
      formattedAmount: paymentLink.formattedAmount,
      currency: paymentLink.currency,
      paymentButtonRenderedInUI: true,
    };
  }

  if (fnName === 'lookup_reservation') {
    const ref = sanitizeText(args.bookingReference || '', 40).toUpperCase();
    const reservation = await lookupHosilaReservation(env, ref, {
      verification: args.verification,
    });
    context.latestReservation = reservation;
    collectedCards.push({ type: 'reservation', reservation });
    return reservation;
  }

  if (fnName === 'modify_reservation') {
    const ref = sanitizeText(args.bookingReference || context.latestReservation?.bookingReference || '', 40).toUpperCase();
    const updated = await modifyHosilaReservation(env, ref, {
      verification: args.verification,
      checkIn: args.checkIn,
      checkOut: args.checkOut,
      adults: args.adults,
      children: args.children,
      specialRequests: args.specialRequests,
      items: args.items,
    });
    context.latestReservation = updated;
    collectedCards.push({ type: 'reservation', reservation: updated });
    return updated;
  }

  if (fnName === 'cancel_reservation') {
    const ref = sanitizeText(args.bookingReference || context.latestReservation?.bookingReference || '', 40).toUpperCase();
    const result = await cancelHosilaReservation(env, ref, {
      verification: args.verification,
      reason: args.reason,
    });
    if (result.cancelled && context.latestReservation?.bookingReference === ref) {
      context.latestReservation = {
        ...context.latestReservation,
        status: 'cancelled',
        paymentStatus: 'failed',
      };
      collectedCards.push({ type: 'reservation', reservation: context.latestReservation });
    }
    return result;
  }

  if (fnName === 'check_payment_status') {
    const payRef = sanitizeText(args.payRef || context.lastPayRef || '', 100);
    if (payRef) {
      const status = await getHosilaPaymentStatus(env, payRef);
      if (status.reservation && context.latestReservation?.bookingReference === status.reservation.bookingReference) {
        context.latestReservation = {
          ...context.latestReservation,
          status: status.reservation.status,
          paymentStatus: status.status,
          totalAmount: status.reservation.totalAmount,
          formattedTotalAmount: status.reservation.formattedTotalAmount,
          amountPaid: status.reservation.amountPaid,
          formattedAmountPaid: status.reservation.formattedAmountPaid,
          balanceRemaining: status.reservation.balanceRemaining,
          formattedBalanceRemaining: status.reservation.formattedBalanceRemaining,
        };
      }
      if (context.latestReservation) {
        collectedCards.push({ type: 'payment_status', status, reservation: context.latestReservation });
      }
      return status;
    }

    const ref = sanitizeText(args.bookingReference || context.latestReservation?.bookingReference || '', 40).toUpperCase();
    const verification =
      args.verification || context.latestReservation?.guestEmail || context.latestReservation?.guestPhone || '';
    if (ref && verification) {
      const reservation = await lookupHosilaReservation(env, ref, { verification });
      context.latestReservation = reservation;
      collectedCards.push({ type: 'reservation', reservation });
      return {
        bookingReference: reservation.bookingReference,
        reservationStatus: reservation.status,
        paymentStatus: reservation.paymentStatus,
        amountPaid: reservation.amountPaid,
        formattedAmountPaid: reservation.formattedAmountPaid,
        balanceRemaining: reservation.balanceRemaining,
        formattedBalanceRemaining: reservation.formattedBalanceRemaining,
      };
    }

    throw new Error('Please provide your booking reference (WEB-...) and email or phone number to check status.');
  }

  throw new Error(`Unknown concierge tool: ${fnName}`);
}

export async function runConciergeTurn({
  env,
  historyMessages = [],
  userText,
  activeReservation = null,
  lastPayRef = null,
  requestOrigin = null,
  cachedRooms = [],
  onTextDelta = null,
}) {
  const todayStr = todayInLagos();
  const systemInstruction = buildSystemInstruction(todayStr, activeReservation, lastPayRef, cachedRooms);
  const contents = buildGeminiContents(historyMessages, userText);

  const collectedCards = [];
  const context = {
    env,
    requestOrigin,
    collectedCards,
    latestReservation: activeReservation,
    lastPayRef,
  };

  let modelUsed = null;
  let finalReply = '';

  for (let round = 0; round < 5; round++) {
    const { data, modelUsed: used } = await callGeminiWithCascade(
      env,
      systemInstruction,
      contents,
      modelUsed,
      onTextDelta
    );
    modelUsed = used;

    const candidate = data?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const functionCalls = parts.filter((p) => p.functionCall);

    if (functionCalls.length === 0) {
      finalReply = parts
        .map((p) => p.text || '')
        .join('')
        .trim();
      break;
    }

    contents.push({ role: 'model', parts });

    const responseParts = [];
    for (const part of functionCalls) {
      const { name, args } = part.functionCall;
      try {
        const result = await executeToolCall(name, args || {}, context);
        responseParts.push({
          functionResponse: {
            name,
            response: { ok: true, data: result },
          },
        });
      } catch (err) {
        responseParts.push({
          functionResponse: {
            name,
            response: { ok: false, error: err.message, status: err.httpStatus || 400 },
          },
        });
      }
    }

    contents.push({ role: 'user', parts: responseParts });
  }

  if (!finalReply) {
    finalReply = 'I’m here to help with your stay at De Palms Hotel. Could you let me know your preferred dates or room category?';
  }

  return {
    reply: finalReply,
    cards: collectedCards,
    reservation: context.latestReservation,
    lastPayRef: context.lastPayRef,
    modelUsed,
  };
}
