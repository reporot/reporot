interface Router {
  post(path: string, handler: () => string): void;
}

export function registerCheckoutRoutes(app: Router): void {
  app.post('/api/v2/orders/finalize', () => 'finalized');
}
