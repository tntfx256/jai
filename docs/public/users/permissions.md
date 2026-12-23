# Permissions and safety

## Actions

Each plugin declares what it can do, and whether each action is allowed, asked or denied. JAI shows a prompt when it must ask. An approval covers that one action.

JAI checks these only for actions a plugin does through JAI. The network hosts and programs a plugin lists are its author's statement. JAI does not enforce them, and a plugin can reach your files and the network on its own.

- **Bash** must be enabled for the session, then each command is approved. **Tools → Revoke Bash Tool Access** turns it off.
- **Terminal** asks before it opens, per chat and folder.
- **ChatGPT background work** (schedules and other runs without you) needs a separate consent for the session: **Providers → Allow ChatGPT Background Work**.
- An incoming email can never start a request on your ChatGPT plan.

If a permission is needed and nobody is there to answer, the action is refused and recorded.

## macOS permissions

**Settings → Permissions** lists them: Full Disk Access, Microphone, Screen Recording, Device Control and Data Access, Automation, Local Network, Reminders, Wake the Mac and Open at Login. Grant only what you use.

## Stay safe

- Tools and plugins run with your user account. There is no sandbox that protects your files from them.
- Use only providers and plugins you trust.
- Text from web pages, files and email can try to instruct the model. Read a prompt before you approve it.
