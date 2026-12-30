'use strict';

// Usage text shown for `claude-org` with no args (exit 2) and for
// help/--help/-h (exit 0). Kept compatible with the original bash version.
const USAGE = `claude-org (alias: ccorg): run Claude Code across several Anthropic orgs you belong to

Background: when one email has multiple Claude orgs (e.g. a personal org and
your company's org) and you hit the usage limit, you want to continue on the other
org. Claude Code has no org-switch command, so claude-org runs it behind a local
proxy that sends each request with the token of an org that is usable. The
claude you work in is not given an org token.
Get a token per org with \`claude setup-token\` (valid 1 year). Store it in
1Password and write its op://vault/item/field reference to
~/.claude/org-tokens/<name>.op, or store the token itself (in plaintext) as
~/.claude/org-tokens/<name>.token. <name> is any label you choose (e.g. work,
personal). The plain login (no env) org is called "default";
no token file is needed for it.

Usage (<prefer> resolves: CLAUDE_ORG_PREFER -> first of CLAUDE_ORG_ORDER -> first
token org alphabetically):
  claude-org proxy [claude args...]   launch via a local proxy; a running session
                                    fails over to another org the moment the 5h
                                    limit hits (needs 2+ org tokens; claude.ai
                                    connector MCPs need a claude.ai login)
  claude-org probe [<name>] [--model <id>]
                                    print the org's 5h window state on one line
                                    (exit 0 when allowed); with --model, probe with
                                    that model and add model_status= (exit 1 when
                                    the org refused it)
  claude-org watch                    wait until <prefer> recovers, then notify
                                    (terminal + optional CLAUDE_ORG_NOTIFY_CMD)
  claude-org status [--model <id>]    show \`claude auth status\` and probe for each
                                    org token
  claude-org list                     list saved org names

When an org is over its limit or refuses its token, the proxy resends the same
request, conversation included, to another saved org. Claude Code sees the 429
only when no other org is left (limited, or its token was rejected or
cannot be read).
To start on a given org, set CLAUDE_ORG_PREFER=<name>.
`;

function printUsage(exitCode) {
  process.stdout.write(USAGE);
  return exitCode;
}

module.exports = { USAGE, printUsage };
