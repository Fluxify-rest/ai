import { type JSONSchema7, jsonSchema } from "ai";
import { z } from "zod";

/** a JSON Schema the model sees as written, and that values are checked against */
export function validatedSchema(schema: unknown, what: string) {
	let zod: z.ZodType;
	try {
		zod = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
	} catch (error) {
		throw new Error(`${what} is not a valid JSON Schema: ${(error as Error).message}`);
	}
	return jsonSchema(schema as JSONSchema7, {
		validate: (value) => {
			const r = zod.safeParse(value);
			return r.success ? { success: true, value: r.data } : { success: false, error: r.error };
		},
	});
}

export const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error);
