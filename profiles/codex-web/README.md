# codex-web profile

Web profile with `dsh-llm-codex-subscription` enabled. New sessions default to `gpt-5.6-terra`; the Web model selector can switch to any model and reasoning effort reported by the local Codex account.

Install profile dependencies once:

```bash
cd ~/.dsh/profiles/codex-web
pnpm install
```

Then start it from any workspace:

```bash
dsh --profile codex-web
```
