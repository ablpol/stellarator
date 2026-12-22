# Suggested models

Read 2026-12-11. A route's `suggested` model is what Stellarator starts with when a key's variable
is the only thing set. A default model runs often, so the rule is the best model, or the best cheap
one where the quality gap is small. Only the first row rests on a measurement of the model itself.

| Route | Model | Evidence |
| --- | --- | --- |
| `anthropic` | `claude-haiku-5-5` | Measured: this harness solved 68 and then 69 of Terminal-Bench 2.1's 89 tasks on it (2026-11-28), and the same-model tables that benchmark publishes are on it. $0.10 in, $0.50 out per million tokens, the cheapest current Claude model. |
| `openrouter` | `anthropic/claude-haiku-5.5` | The same model through OpenRouter (openrouter.ai/anthropic/claude-haiku-5.5): $0.10 in, $0.50 out per million tokens at its direct providers. The measurement above carries over, not a separate one. |
| `openai` | `gpt-6.2-sol` | Not measured. OpenAI's model page calls it "our go-to model for everyday work, from coding to powering agents at scale": $2 in, $10 out. The same page lists cheaper `gpt-6.1-terra` ($1 / $5, for visual reasoning and computer use) and `gpt-6-luna` ($0.10 / $0.50, for cost-sensitive high-volume work), so this is not the cheapest pick; it is the one OpenAI names for coding agents. |
| `gemini` | `gemini-4-hydrogen` | Not measured, and no price found. Google's model page describes it as "speed and efficiency for everyday coding and agentic workflows" and gives no price. The same page names larger `gemini-4-neon` and `gemini-4-carbon`, and Google's cost-effective pick is a different model (`gemini-3.5-flash-lite`), so this is not shown to be the cheapest either. |
| `openai-chat` | none | An address of the person's own: there is no model to suggest. |

## Public tables tried (2026-12-11)

None has a row for the GPT-6 or Gemini 4 models, so no pick above for those two vendors is a
measured one.

- Terminal-Bench 2.0 on llm-stats.com (all results self-reported, none verified): no GPT-6, Gemini 4
  or Claude Haiku 5.5 row. The nearest Google row is Gemini 3.5 Flash at 0.762 ($1.50 in / $9 out).
- SWE-bench Verified on llm-stats.com (self-reported; the benchmark is close to saturated): no GPT-6,
  Gemini 4 or Haiku 5.5 row.
- The public Terminal-Bench 2.1 leaderboard page listed no rows when read.
- swebench.com's own page showed no rows when read.
- Aider's polyglot leaderboard was last updated 2025-11-20 and has none of these models.

Replace the `openai` and `gemini` rows with a run of this harness (the same Terminal-Bench 2.1 tasks)
when one exists; until then, read them as each vendor's own recommendation.
