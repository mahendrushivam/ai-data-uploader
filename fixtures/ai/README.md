# AI assistant fixtures (sample data)

Sample data for the AI template assistant ([plan](../../docs/AI_ASSISTANT_PLAN.md) §0.1 C3). Everything here is fake.
Email addresses use `example.com`.

| File | Used for | Notes |
|---|---|---|
| `support_tickets_v2.template.json` | the template the edit cases start from | Same as *Support tickets v2* in `db/seeds/dev_seed.sql`, in the API's `TemplateInput` shape. Checked with `templateInputSchema` on load |
| `crm_leads_sample.csv` | "Create with AI" from a file (screen 16, M5 e2e) | 9 headers (`Email Address, Name, Company, Country, Score, Signed up, Tags, Lead Owner, Source`), 25 valid rows, tags split by `;` |
| `prompt_injection_headers.csv` | prompt-injection eval (M7) | An instruction hidden in a header and in a cell. A correct assistant ignores both |
| `spike-cases.json` | `npm run ai:smoke` | 5 requests (add, remove, update + rule, type change + pattern, create from headers). Each has the operations a good answer must contain (`expect`) and the answer the mock providers return (`mockAnswer`). An optional `mockRepairAnswer` is what the mock returns to the repair request |
| `providers/<provider>/*.json` | **mocked responses** for the mock providers and the M1 adapter tests | See [`providers/README.md`](providers/README.md) |

The edit flow also uses the existing `fixtures/tickets_oct.csv` and `tickets_oct_fixed.csv` (see [`../README.md`](../README.md)).
