// send-plan: receives a plan from fitnessforge.online, saves it, emails it to the
// Fitness Forge inbox, and emails first-time clients the link to sign their
// new-client forms (DocuSeal). Deployed as a Supabase Edge Function with
// "Verify JWT" turned off, since the website calls it without a login.
//
// Secrets: RESEND_API_KEY (set by hand). SUPABASE_URL and the service key are
// provided by Supabase automatically.
//
// GET (any query) is a keep-awake ping: it reads the table once and answers {ok}.
//
// Every plan email to the inbox also carries a filled-in Client Billing Statement
// (billing.js). The blank template is "billing-statement.pdf" in the private
// Storage bucket "templates".

import { createClient } from 'npm:@supabase/supabase-js@2';
import * as PDFLib from 'npm:pdf-lib@1.17.1';
import { buildStatement } from './billing.js';

const INBOX = 'information.fitness.forge@gmail.com';
const FROM = 'Fitness Forge <hello@fitnessforge.online>';
const FORMS_LINK = 'https://docuseal.com/d/mrt1gH2r2h9e1A';
const ALLOWED_ORIGINS = [
  'https://fitnessforge.online',
  'https://www.fitnessforge.online',
  'http://localhost:4330',
];
const MAX_PER_HOUR = 5; // plans from one sender

function serviceKey(): string {
  const legacy = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) return legacy;
  // Newer projects may only have the new-style secret keys, as JSON.
  try {
    const keys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}');
    return keys.default ?? Object.values(keys)[0] ?? '';
  } catch {
    return '';
  }
}

const db = createClient(Deno.env.get('SUPABASE_URL')!, serviceKey(), {
  auth: { persistSession: false },
});

function cors(origin: string) {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    Vary: 'Origin',
  };
}

function reply(body: unknown, status: number, origin: string) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(origin), 'Content-Type': 'application/json' },
  });
}

const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

async function hash(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('forge:' + text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sendEmail(message: Record<string, unknown>) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${Deno.env.get('RESEND_API_KEY')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: FROM, ...message }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
}

// Looks up a promo code (table promo_codes). Returns null if it doesn't exist,
// is switched off, or has passed its end date.
async function findPromo(raw: unknown) {
  const code = clip(raw, 40).toUpperCase();
  if (!code) return null;
  const { data, error } = await db.from('promo_codes')
    .select('code, percent_off, amount_off, ends_on, active').eq('code', code).maybeSingle();
  if (error) throw error;
  if (!data || !data.active) return null;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());
  if (data.ends_on && data.ends_on < today) return null;
  const percentOff = Number(data.percent_off) || 0;
  const amountOff = Number(data.amount_off) || 0;
  const label = [percentOff ? `${percentOff}% off` : '', amountOff ? `$${amountOff} off` : '']
    .filter(Boolean).join(' + ') || 'no discount';
  return { code: data.code as string, percentOff, amountOff, label };
}

let template: Uint8Array | null = null;
async function billingTemplate() {
  if (!template) {
    const { data, error } = await db.storage.from('templates').download('billing-statement.pdf');
    if (error || !data) throw new Error(`Template not found: ${error?.message}`);
    template = new Uint8Array(await data.arrayBuffer());
  }
  return template;
}

function toBase64(bytes: Uint8Array) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// What the client picked, as sent by the website: the goal's service, the
// consultation and the add-ons, with their prices.
function readItems(items: unknown) {
  const it = (items && typeof items === 'object' ? items : {}) as Record<string, any>;
  const num = (v: unknown) => (typeof v === 'number' && isFinite(v) && v >= 0 && v < 100000 ? v : 0);
  const c = it.consult && typeof it.consult === 'object' ? it.consult : null;
  return {
    service: clip(it.service, 100),
    consult: c && {
      id: clip(c.id, 40), name: clip(c.name, 100), length: clip(c.length, 100), price: num(c.price), from: c.from === true,
    },
    addons: (Array.isArray(it.addons) ? it.addons : []).slice(0, 10).map((a: any) => ({
      key: clip(a?.key, 40),
      name: clip(a?.name, 100),
      cost: {
        min: num(a?.cost?.min),
        max: num(a?.cost?.max),
        every: ['week', 'month'].includes(a?.cost?.every) ? a.cost.every : undefined,
      },
    })),
  };
}

function clientEmail(firstName: string) {
  const text = `Hi ${firstName},

Thanks for sending your plan to the Forge! Since you're a new client, please review and sign your five new-client forms before we begin:

${FORMS_LINK}

It takes about 10 minutes. When you're done, a signed copy goes to you and to Fitness Forge automatically, so there's nothing to email back.

We'll be in touch soon about your plan.

Fitness Forge`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f1ec;font-family:Georgia,serif;color:#2a1d16">
<div style="max-width:520px;margin:0 auto;background:#fffaf5;border-radius:12px;padding:28px;border:1px solid #ead9c8">
<p style="margin:0 0 6px;color:#c2571a;font:600 12px/1.4 Arial,sans-serif;letter-spacing:.12em;text-transform:uppercase">Fitness Forge</p>
<p style="font-size:17px;line-height:1.55">Hi ${escapeHtml(firstName)},</p>
<p style="font-size:17px;line-height:1.55">Thanks for sending your plan to the Forge! Since you're a new client, please review and sign your five new-client forms before we begin:</p>
<p style="text-align:center;margin:26px 0"><a href="${FORMS_LINK}" style="display:inline-block;background:#d9611e;color:#fff;text-decoration:none;font:600 16px Arial,sans-serif;padding:13px 26px;border-radius:999px">Sign your forms</a></p>
<p style="font-size:17px;line-height:1.55">It takes about 10 minutes. When you're done, a signed copy goes to you and to Fitness Forge automatically, so there's nothing to email back.</p>
<p style="font-size:17px;line-height:1.55">We'll be in touch soon about your plan.</p>
<p style="font-size:17px;line-height:1.55;margin-bottom:0">Fitness Forge</p>
</div></body></html>`;
  return { text, html };
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin') ?? '';
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(origin) });

  if (req.method === 'GET') {
    const { error } = await db.from('plan_requests').select('id').limit(1);
    return reply({ ok: !error }, error ? 500 : 200, origin);
  }
  if (req.method !== 'POST') return reply({ ok: false }, 405, origin);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return reply({ ok: false, error: 'Bad request' }, 400, origin);
  }
  // The tally's "Apply" button checks a promo code on its own.
  if (body.action === 'promo') {
    try {
      const promo = await findPromo(body.code);
      return reply({ ok: !!promo, promo }, 200, origin);
    } catch (err) {
      console.error('Promo check failed', err);
      return reply({ ok: false, error: 'Could not check the code' }, 500, origin);
    }
  }

  // The hidden "botcheck" box is only ticked by bots: pretend it worked.
  if (body.botcheck) return reply({ ok: true }, 200, origin);

  const name = clip(body.name, 200);
  const email = clip(body.email, 254);
  const goal = clip(body.goal, 200);
  const plan = clip(body.plan, 5000);
  const about = clip(body.about, 5000);
  const firstTime = body.firstTime === true;
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return reply({ ok: false, error: 'A name and a valid email are needed' }, 400, origin);
  }

  const ipHash = await hash(req.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? '');
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const { count: recent } = await db.from('plan_requests')
    .select('id', { count: 'exact', head: true })
    .eq('ip_hash', ipHash).gte('created_at', hourAgo);
  if ((recent ?? 0) >= MAX_PER_HOUR) {
    return reply({ ok: false, error: 'Too many plans sent. Please try again later.' }, 429, origin);
  }

  // Forms email for first-time clients, at most once a day per address.
  let formsNote = '';
  let formsSent = false;
  if (firstTime) {
    const dayAgo = new Date(Date.now() - 86400_000).toISOString();
    const { count: sentToday } = await db.from('plan_requests')
      .select('id', { count: 'exact', head: true })
      .eq('email', email).eq('forms_sent', true).gte('created_at', dayAgo);
    if ((sentToday ?? 0) > 0) {
      formsNote = 'First-time client: the forms link was already emailed to them earlier today.';
    } else {
      try {
        const { text, html } = clientEmail(name.split(/\s+/)[0]);
        await sendEmail({
          to: [email],
          reply_to: INBOX,
          subject: 'Your Fitness Forge new-client forms',
          text,
          html,
        });
        formsSent = true;
        formsNote = 'First-time client: the new-client forms link was emailed to them automatically.';
      } catch (err) {
        console.error('Forms email failed', err);
        formsNote = `First-time client: the forms email did NOT go out. Please forward this link: ${FORMS_LINK}`;
      }
    }
  }

  // A promo code is checked again here, so only real codes reach the bill.
  let promo: Awaited<ReturnType<typeof findPromo>> = null;
  let promoNote = '';
  if (clip(body.promo, 40)) {
    try {
      promo = await findPromo(body.promo);
      promoNote = promo
        ? `Promo code: ${promo.code} (${promo.label})`
        : `Promo code "${clip(body.promo, 40)}" was entered but isn't valid; it was not applied.`;
    } catch (err) {
      console.error('Promo check failed', err);
      promoNote = `Promo code "${clip(body.promo, 40)}" could not be checked; apply it by hand if it's real.`;
    }
  }

  // The filled-in billing statement, for Adam to check and send on.
  const attachments: { filename: string; content: string }[] = [];
  let billNote = '';
  try {
    const { bytes, bill } = await buildStatement(PDFLib, await billingTemplate(), {
      name, email, firstTime, promo, ...readItems(body.items),
    });
    const day = new Date().toISOString().slice(0, 10);
    attachments.push({
      filename: `Billing Statement - ${name.replace(/[^\p{L}\p{N} .'-]/gu, '')} - ${day}.pdf`,
      content: toBase64(bytes),
    });
    billNote = `Billing statement attached: $${bill.total.toFixed(2)} (${bill.period}). Check it, edit any amount, and send it to the client.`;
  } catch (err) {
    console.error('Billing statement failed', err);
    billNote = 'The billing statement could not be made this time; please fill one in by hand.';
  }

  const inboxText = [
    ...(formsNote ? [formsNote, ''] : []),
    ...(promoNote ? [promoNote] : []),
    billNote,
    '',
    plan,
    '',
    'A bit about me and my goals:',
    about || '(nothing added)',
    '',
    `From: ${name} <${email}>`,
  ].join('\n');

  try {
    await sendEmail({
      to: [INBOX],
      reply_to: email,
      subject: `Forge Interest: ${goal || 'New plan'}`,
      text: inboxText,
      ...(attachments.length ? { attachments } : {}),
    });
  } catch (err) {
    console.error('Inbox email failed', err);
    // Let the website fall back to its backup sender.
    return reply({ ok: false, error: 'Email failed', formsSent }, 502, origin);
  }

  const { error } = await db.from('plan_requests').insert({
    name, email, goal, first_time: firstTime, plan, about, ip_hash: ipHash, forms_sent: formsSent,
    promo_code: promo?.code ?? null,
  });
  if (error) console.error('Saving the plan failed', error);

  return reply({ ok: true, formsSent }, 200, origin);
});
