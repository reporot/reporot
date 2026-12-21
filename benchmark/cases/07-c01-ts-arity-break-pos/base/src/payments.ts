export async function chargeCustomer(customerId: string, cents: number): Promise<boolean> {
  return Boolean(customerId) && cents > 0;
}
