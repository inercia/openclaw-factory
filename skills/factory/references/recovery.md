# Unknown outcomes

Read this when a command times out or its result is ambiguous.

Treat the mutation as unknown, not failed. Inspect state before retrying:

```bash
bd -C <root> show <ticket-id> --json
bd -C <root> history <ticket-id>
```

A store-lock error may mean another agent is writing. Re-read and retry only your
own operation after confirming the result.
