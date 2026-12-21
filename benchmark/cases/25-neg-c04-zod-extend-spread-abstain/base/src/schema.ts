import { z } from 'zod';

const sharedFields = {
  region: z.string(),
  legacyTag: z.string(),
};

const BaseSchema = z.object({
  a: z.string(),
  oldProp: z.number(),
});

export const ExtendedSchema = BaseSchema.extend({
  b: z.boolean(),
});

export const SpreadSchema = z.object({
  ...sharedFields,
  extraFlag: z.boolean(),
});
