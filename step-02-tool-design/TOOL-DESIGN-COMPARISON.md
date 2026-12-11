# Bad vs Good Tool Design (Step 02)

This compares a deliberately bad notes tool (`src/bad-tool-design.example.ts`) with the good notes toolset in `src/index.ts`.

## Bad design (`doThing`)

- **Vague name:** `doThing` gives the model no clue it manages notes.
- **Vague description:** "Handles notes." does not say when to use it or what actions exist.
- **Loose schema:** `action/id/text` are all optional strings, so invalid calls look "valid" to the schema.
- **Wrong granularity:** one tool does list/get/create/delete via `action`, so annotations and behavior are ambiguous.
- **No annotations:** the host cannot tell which calls are read-only vs destructive.
- **Poor errors/output:** throws opaque errors ("bad id") and returns unstructured text like "ok".

Result: the model is more likely to pick the wrong tool, pass malformed arguments, or call a destructive action without clear intent.

## Good design (`list_notes`, `get_note`, `create_note`, `delete_note`)

- **Specific names:** each tool name matches user intent ("list", "get", "create", "delete" notes).
- **Actionable descriptions:** each description says when to use the tool and what it returns.
- **Tight schemas:** required fields, length limits, regex/enum-like constraints (tags), and clear field descriptions.
- **Right granularity:** separate tools so read and destructive actions are distinct.
- **Annotations:** read tools marked `readOnlyHint`; `delete_note` marked `destructiveHint: true`.
- **Structured + recoverable results:** every tool returns structured content plus a short text summary; errors explain what went wrong and what to do next (e.g. "use list_notes").

Result: the model can choose the correct tool more reliably, inputs fail early with clear messages, and hosts can apply safer confirmation behavior for destructive actions.
