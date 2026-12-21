import { z } from 'zod';

export const WebhookConfigSchema = z.object({
  endpointUrl: z.string(),
  signingAlgorithm: z.string(),
});
