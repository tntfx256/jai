# Security

Report suspected vulnerabilities privately to [jai@tntfx.io](mailto:jai@tntfx.io). Include the affected version, impact and a minimal reproduction using synthetic data. Keep confidential details out of public issues. When the public repository enables GitHub private vulnerability reporting, that is also an appropriate channel.

The maintainer will review reproducible reports, coordinate disclosure and document fixes in the release notes. JAI is a developer preview. Security fixes target the current preview release and current supported source branch.

JAI runs local tools and installed plugin processes with the user's permissions. Signed packages establish integrity and their catalogued signing identity. Plugin processes have no operating-system sandbox. User-reviewed operation declarations constrain services provided through the host. The declared network hosts and programs are not enforced. Offline clients cannot receive new revocations, and a compromised authorized catalog key could introduce a new apparently trusted publisher on a device without earlier identity records. The Bash tool requires explicit session enablement and per-command approval. Tool approvals help users control actions but do not create operating-system isolation. Connected providers receive data required for requests. Only install software and connect accounts you trust.
