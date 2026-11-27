/**
 * Templates live in the notification-service: order-service says WHAT happened
 * (template id + data), never HOW the email looks. Changing wording = deploy one service.
 */
export class UnknownTemplateError extends Error {
  constructor(template) { super(`unknown template: ${template}`); this.name = 'UnknownTemplateError'; }
}

const money = ({ amount, currency }) => `${(amount / 100).toFixed(2)} ${currency}`;

const TEMPLATES = {
  'order-confirmed': {
    required: ['orderId', 'total'],
    render: (d) => ({
      subject: `Order ${d.orderId} confirmed`,
      text: `Thank you! Your order ${d.orderId} is confirmed. Total: ${money(d.total)}.`,
      sms: `ShopFlow: order ${d.orderId} confirmed (${money(d.total)}).`,
    }),
  },
  'order-cancelled': {
    required: ['orderId', 'reason'],
    render: (d) => ({
      subject: `Order ${d.orderId} cancelled`,
      text: `Your order ${d.orderId} was cancelled (${d.reason}). Any payment will be refunded.`,
      sms: `ShopFlow: order ${d.orderId} cancelled.`,
    }),
  },
};

export const TEMPLATE_IDS = Object.keys(TEMPLATES);

export function renderTemplate(template, data) {
  const t = TEMPLATES[template];
  if (!t) throw new UnknownTemplateError(template);
  const missing = t.required.filter((k) => data?.[k] === undefined);
  if (missing.length > 0) throw new UnknownTemplateError(`${template} (missing data: ${missing.join(', ')})`);
  return t.render(data);
}
