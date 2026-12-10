# Sample sales policies

Two companies' policies, loaded by `npm run embed` (scripts/embed.ts), one passage per numbered rule.

| Folder | Loaded for | New-customer discount limit |
| --- | --- | --- |
| `company-a/` | Ayesha's company (shared tier) | 15% |
| `company-b/` | Bilal's company (dedicated tier, its own database) | 10% |

The two sets cover the same topics with different rules, so the same question asked by each company must get that company's own answer. Each file's name (without `.md`) is the document's ID in citations. The format is a `# Title` line followed by rules numbered 1, 2, 3, ... (see `src/policies/split.ts`).
