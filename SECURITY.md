# Security policy

Roots is in beta. Security fixes go into `main` and the next release. Only the newest release is supported.

## Report a vulnerability

[Open a private security advisory](https://github.com/Coding-M8s/roots/security/advisories/new). Do not open a public issue or pull request.

Include the output of `roots --version`, your operating system, the agent and its version, the steps, and what an attacker gains. Remove keys, tokens and private code.

## What counts

Roots starts coding agents with your permissions. These reports are especially useful:

- An agent changes a file or runs a command without a question when the access level says that it must ask.
- Text from a repository, a pull request, an issue or another agent raises an access level or runs a command.
- Roots shows, logs or sends a key or token.
- Roots uses a login that you did not permit, or changes who pays without a confirmation.

This is expected, not a vulnerability:

- At `full` access, an agent does everything without a question.
- An agent's own program has bugs of its own. Report these to its provider.
