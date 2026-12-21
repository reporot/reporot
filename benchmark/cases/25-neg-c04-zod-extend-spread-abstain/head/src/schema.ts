import { z } from 'zod';

const sharedFields = {
  region: z.string(),
};

const BaseSchema = z.object({
  a: z.string(),
});

export const ExtendedSchema = BaseSchema.extend({
  c: z.boolean(),
});

export const SpreadSchema = z.object({
  ...sharedFields,
});
