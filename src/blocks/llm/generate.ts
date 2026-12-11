import { block, param } from "@fluxify/sdk/blocks";
import { generateText } from "ai";

export default block({
	name: "fluxify/ai/llm/generate",
	label: "LLM generate",
	description: "Asks a model for a text answer to a prompt.",
	docs: `Sends a prompt to the model of an AI integration and returns its answer.

## When to use it
One model call with no tools: summarize, classify, rewrite, answer a question.

## Inputs
| Name | Required | Default |
| :--- | :--- | :--- |
| Model | Yes | |
| Prompt | Yes | |
| System prompt | No | |

## Outputs
Returns \`{ text, usage, finishReason }\` on the \`source\` handle. \`usage\` holds the token counts.`,
	permissions: { integrations: ["ai"] },
	params: {
		llm: param.integration({ kind: "ai", label: "Model", required: true }),
		prompt: param.string({ label: "Prompt", required: true }),
		system: param.string({ label: "System prompt" }),
	},
	async run({ params, ctx }) {
		const ai = await ctx.integrations.get<"ai">(params.llm);
		const model = ai.languageModel();
		const modelId = model.modelId;
		// span attributes follow the OTel GenAI semantic conventions
		const result = await ctx.span(
			`chat ${modelId}`,
			async (span) => {
				const r = await generateText({
					model,
					prompt: params.prompt,
					system: params.system || undefined,
					abortSignal: ctx.signal,
				});
				span.setAttributes({
					"gen_ai.response.finish_reasons": [r.finishReason],
					...(r.usage.inputTokens !== undefined && {
						"gen_ai.usage.input_tokens": r.usage.inputTokens,
					}),
					...(r.usage.outputTokens !== undefined && {
						"gen_ai.usage.output_tokens": r.usage.outputTokens,
					}),
				});
				return r;
			},
			{ attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": modelId } },
		);
		return {
			output: { text: result.text, usage: result.usage, finishReason: result.finishReason },
		};
	},
});
