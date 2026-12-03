// Fills in Adam's Client Billing Statement (a one-page PDF) from a plan sent on the
// website. Every value goes into an editable form field, so Adam can change an amount
// in Chrome, Acrobat or Preview before sending it to the client.
//
// Plain JavaScript so the same file runs in the Supabase function and in a browser
// test page. Pass in the pdf-lib module: buildStatement(PDFLib, templateBytes, plan).
//
// Pricing rules (Adam can edit the PDF when a plan differs):
// - Monthly items (Extended Consults, Forgemaster Access, Constant Flame) are
//   pro-rated by the week of the month the plan was sent: days 1-7 100%,
//   8-14 75%, 15-21 50%, 22 to the end 25%. Constant Flame counts 4 weeks a month.
// - One-off items (Quick and Standard consults, Personal Forge Training, Testing
//   the Fire) are charged in full; "starting at" prices and ranges use the lowest price.
// - The first-time client discount comes off the total, then any promo code
//   (plan.promo: { code, percentOff, amountOff, label }). The total never goes below $0.

export const DISCOUNT = 25;
const MONTHLY_CONSULTS = ['apprentice'];

// Positions are in PDF points from the top-left of the page, measured from the template.
const PAGE_H = 841.92;
const INFO = {
  name: [161, 129.3, 297.5, 154.6],
  email: [161, 154.6, 297.5, 179.8],
  date: [408.7, 129.3, 545.8, 154.6],
  period: [408.7, 154.6, 545.8, 179.8],
};
const COLS = { desc: [52.4, 318.2], rate: [319.5, 436.5], amount: [437.8, 545.8] };
const ROWS = [[445.6, 470.2], [471.4, 495.4], [496.7, 521.2], [522.5, 547.1], [548.4, 572.3]];
const PROMO = [573.6, 599.5];
const TOTAL = [602, 629.9];
const WHITE = [1, 1, 1];
const GREY = [247 / 255, 250 / 255, 251 / 255];

const money = (n) => `$${n.toFixed(2)}`;

// The day of the month and the date in Montréal, whatever time zone the server is in.
function montreal(now) {
  const part = (opts) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', ...opts }).format(now);
  return {
    day: Number(part({ day: 'numeric' })),
    date: part({ year: 'numeric', month: 'long', day: 'numeric' }),
    month: part({ year: 'numeric', month: 'long' }),
  };
}

export function tierFor(day) {
  if (day <= 7) return { week: 1, share: 1 };
  if (day <= 14) return { week: 2, share: 0.75 };
  if (day <= 21) return { week: 3, share: 0.5 };
  return { week: 4, share: 0.25 };
}

const pct = (share) => `${Math.round(share * 100)}%`;

// The rows of the "Selected Services & Charges" table, and the totals.
export function charges(plan, now = new Date()) {
  const when = montreal(now);
  const tier = tierFor(when.day);
  const rows = [];
  const c = plan.consult;
  if (c) {
    // The length only fits when it's short, like "30 minutes".
    const length = c.length && c.length.length <= 12 ? ` (${c.length})` : '';
    const desc = `${plan.service ? plan.service + ': ' : ''}${c.name}${length}`;
    if (MONTHLY_CONSULTS.includes(c.id)) {
      rows.push({ desc, rate: `$${c.price}/month x ${pct(tier.share)}`, amount: c.price * tier.share });
    } else {
      rows.push({ desc, rate: `$${c.price}${c.from ? ' (starting at)' : ''}`, amount: c.price });
    }
  }
  for (const a of plan.addons || []) {
    const min = a.cost?.min ?? 0;
    const max = a.cost?.max ?? min;
    if (a.key === 'none' || (min === 0 && max === 0)) continue;
    if (a.cost?.every === 'week') {
      const weeks = 4 * tier.share;
      rows.push({ desc: a.name, rate: `$${min}/week x ${weeks} week${weeks === 1 ? '' : 's'}`, amount: min * weeks });
    } else if (a.cost?.every === 'month') {
      rows.push({ desc: a.name, rate: `$${min}/month x ${pct(tier.share)}`, amount: min * tier.share });
    } else if (max > min) {
      rows.push({ desc: a.name, rate: `$${min}-${max} (lowest shown)`, amount: min });
    } else {
      rows.push({ desc: a.name, rate: `$${min} x 1`, amount: min });
    }
  }
  const subtotal = rows.reduce((s, r) => s + r.amount, 0);
  // The first-time discount comes off first, then any promo code; the total never goes below $0.
  const firstOff = plan.firstTime ? Math.min(DISCOUNT, subtotal) : 0;
  const afterFirst = subtotal - firstOff;
  const p = plan.promo;
  const promoOff = p ? Math.min(afterFirst, (afterFirst * (p.percentOff || 0)) / 100 + (p.amountOff || 0)) : 0;
  // The row after "Promo Code Applied:" is short, so the wording is shorter when both apply.
  const parts = [];
  if (firstOff) parts.push({ desc: p ? 'First-time discount' : 'First-time client discount', rate: `$${DISCOUNT} off` });
  if (p) parts.push({ desc: p.code, rate: p.label });
  return {
    when,
    period: `${when.month}, Week ${tier.week} (${pct(tier.share)})`,
    rows: rows.slice(0, ROWS.length),
    discount: firstOff + promoOff,
    discountDesc: parts.map((x) => x.desc).join(' + '),
    discountRate: parts.map((x) => x.rate).join(' + '),
    total: afterFirst - promoOff,
  };
}

export async function buildStatement(PDFLib, templateBytes, plan, now = new Date()) {
  const { PDFDocument, StandardFonts, rgb } = PDFLib;
  const bill = charges(plan, now);
  const doc = await PDFDocument.load(templateBytes);
  const page = doc.getPage(0);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const form = doc.getForm();
  const ink = rgb(0.12, 0.16, 0.23);
  let n = 0;

  function field(text, x0, top, x1, bottom, { size = 9, bg = WHITE, align = 0, useBold = false } = {}) {
    const f = form.createTextField(`field${++n}`);
    f.setText(text);
    f.setAlignment(align);
    f.addToPage(page, {
      x: x0 + 3,
      y: PAGE_H - bottom + 2.5,
      width: x1 - x0 - 6,
      height: bottom - top - 5,
      font: useBold ? bold : font,
      textColor: ink,
      backgroundColor: rgb(...bg),
      borderWidth: 0,
    });
    f.setFontSize(size);
    f.updateAppearances(useBold ? bold : font);
    return f;
  }

  field(plan.name, ...INFO.name);
  field(plan.email, ...INFO.email);
  field(bill.when.date, ...INFO.date);
  field(bill.period, ...INFO.period, { size: 8 });

  ROWS.forEach(([top, bottom], i) => {
    const r = bill.rows[i];
    field(r ? r.desc : '', COLS.desc[0], top, COLS.desc[1], bottom, { size: 8.5 });
    field(r ? r.rate : '', COLS.rate[0], top, COLS.rate[1], bottom, { size: 8.5 });
    field(r ? money(r.amount) : '', COLS.amount[0], top, COLS.amount[1], bottom, { align: 2 });
  });

  // "Promo Code Applied:" is printed at the start of the row, so the text starts after it.
  field(bill.discountDesc, 152, PROMO[0], COLS.desc[1], PROMO[1], { size: 8.5, bg: GREY });
  field(bill.discountRate, COLS.rate[0], PROMO[0], COLS.rate[1], PROMO[1], { size: 8.5, bg: GREY });
  field(bill.discount ? `-${money(bill.discount)}` : '', COLS.amount[0], PROMO[0], COLS.amount[1], PROMO[1], { bg: GREY, align: 2 });
  field(money(bill.total), COLS.amount[0], TOTAL[0], COLS.amount[1], TOTAL[1], { size: 10, bg: GREY, align: 2, useBold: true });

  return { bytes: await doc.save({ updateFieldAppearances: false }), bill };
}
