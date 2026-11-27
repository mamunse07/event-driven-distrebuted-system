/** Domain → API representation (matches docs/api/order-service.openapi.yaml). */
export function presentOrder(order) {
  return {
    id: order.id,
    status: order.status,
    currency: order.currency,
    totalAmount: order.total.amountMinor,                              // deprecated (Part 36.6): use total
    total: { amountMinor: order.total.amountMinor, currency: order.total.currency },
    cancellationReason: order.cancellationReason,
    lines: order.lines.map((l) => ({
      sku: l.sku.value,
      productName: l.productName,
      unitPrice: l.unitPrice.amountMinor,
      quantity: l.quantity.value,
    })),
    createdAt: order.placedAt.toISOString(),
  };
}
