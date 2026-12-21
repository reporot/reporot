interface Router {
  post(path: string, handler: () => string): void;
}

export function registerCheckoutRoutes(app: Router): void {
  app.post('/api/v1/checkout/confirm', () => 'confirmed');
}
