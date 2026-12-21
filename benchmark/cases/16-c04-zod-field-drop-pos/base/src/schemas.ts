import { z } from 'zod';

export const WebhookConfigSchema = z.object({
  endpointUrl: z.string(),
  retryBackoffMs: z.number(),
  signingAlgorithm: z.string(),
});
