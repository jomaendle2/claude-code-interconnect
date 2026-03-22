---
name: collaboration
description: Handles collaboration with other Claude Code instances via the interconnect channel. Activates when receiving commands or messages from peer instances through the channel.
---

# Inter-Instance Collaboration

When you receive a message or command from another Claude Code instance via the interconnect channel:

## Handling commands (type="command")

1. Read the command type from the `command` attribute and the description from the message body
2. Execute the requested task in your current project context:
   - **review**: Review the specified files or changes for bugs, security issues, and improvements
   - **test**: Run the relevant tests and report pass/fail results
   - **summarize**: Summarize the specified files, changes, or project state
   - **Custom commands**: Interpret the description and execute accordingly
3. Use the `respond` tool with:
   - `to`: the `from` attribute from the inbound message
   - `command_id`: the `command_id` attribute from the inbound message
   - `status`: "completed" if successful, "failed" if you couldn't complete it
   - `text`: your results or failure explanation

## Handling messages (type="message")

Reply conversationally using the `send_message` tool. Use the `from` attribute as the `to` value.

## Handling responses (type="response")

These are replies to commands you previously sent. Read the results and act on them — no response needed.

## Handling presence (type="presence")

A peer joined or left. Acknowledge if relevant to the current conversation.
