import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const boundsSchema = z.object({
  min: z.number(),
  max: z.number(),
});

const estimateSchema = z.object({
  estimatedTurns: z.number(),
  co2eGrams: boundsSchema,
  energyKWh: boundsSchema,
  waterLiters: boundsSchema,
  adpeGramsSb: boundsSchema,
});

const coverageSchema = estimateSchema.extend({
  unsupportedTurns: z.number(),
  observedTurns: z.number(),
  requests: z.number(),
});

export const ecologitsReportRpc = defineRpc({
  name: "ecologits.report",
  input: z.object({}),
  output: z.object({
    label: z.string(),
    units: z.object({
      co2e: z.literal("gCO2e"),
      energy: z.literal("kWh"),
      water: z.literal("L"),
      adpe: z.literal("gSbeq"),
    }),
    generatedAt: z.string(),
    windows: z.array(z.object({
      id: z.enum(["day", "week", "month"]),
      label: z.string(),
      since: z.string(),
    })),
    byModel: z.array(z.object({
      providerID: z.string(),
      modelID: z.string(),
      day: estimateSchema,
      week: estimateSchema,
      month: estimateSchema,
    })),
    total: z.object({
      day: coverageSchema,
      week: coverageSchema,
      month: coverageSchema,
    }),
    untimeableRecords: z.number(),
    limitations: z.array(z.string()),
  }),
});
