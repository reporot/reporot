export function reconcileLegacyInvoiceBatch(batchId: string): void {
  if (!batchId.trim()) {
    throw new Error('batchId is required');
  }
}

export function getInvoiceSummary(invoiceId: string): string {
  return `invoice:${invoiceId}`;
}
