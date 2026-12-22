# Pi Pocket's documentation

Pi Pocket's code is the source of truth.

- [AGENTS.md](../AGENTS.md): how to work on the code from inside Pi Pocket.
- [Architecture roadmap](architecture-roadmap.md): target modular architecture and phased migration path.
- [Public extension API](../types/pocket.d.ts): the types an extension module uses.
- [Examples](examples/): working extension modules.

Before you change Pi Pocket's code:

- Ask first. Say what you will change and why, then wait for a yes, unless the person asked for exactly that change.
- Do not test on live data. Check a change on a copy with its own data folder (`node test/serve.ts`), not on the server that people use.
- Do not restart while your own tool call runs, and do not restart without asking. Tell the person to use Menu → Restart server.
