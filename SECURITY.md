# Security

Report a vulnerability privately through GitHub: **Security → Report a vulnerability** on
https://github.com/dev0psai/tim-agent (private vulnerability reporting). Please don't open a public
issue for it. You should get an answer within a few days.

Supported: the latest release. Releases are checked before they are published (secret scan of the
package, its contents, `npm audit`, registry signatures, OSV) and install a pinned dependency tree;
see `packaging/README.md`.

tim-agent runs the commands a model asks for, with your permissions. The optional risk gate
(`TIM_AGENT_CONFIRM=1`) catches common destructive commands; it is not a sandbox.
