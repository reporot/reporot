export async function chargeCustomer(
  customerId: string,
  cents: number,
  currency: string,
  idempotencyKey: string
): Promise<boolean> {
  return Boolean(customerId) && cents > 0 && Boolean(currency) && Boolean(idempotencyKey);
}
