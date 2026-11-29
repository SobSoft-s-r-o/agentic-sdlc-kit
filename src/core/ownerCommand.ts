export type OwnerAction = 'approve' | 'accept' | 'ran' | 'merge' | 'cancel';

export interface OwnerCommand {
  action: OwnerAction;
  /** Only `/cancel`: the rest of its line. */
  reason?: string;
  /**
   * Only `/approve type <id>`: the task type the owner approves changing to, lowercase (empty when
   * no id follows). Such a comment authorizes `task set-type`, never a stage.
   */
  typeId?: string;
  /**
   * Only `/approve`, `/accept` and `/ran`: the task the owner names, as in `/approve 11` or
   * `/accept #7 thanks` (a positive whole number, then the end of the line or whitespace; punctuation
   * stuck to the number, as in `/approve 11.`, and words after it are ignored). Absent when no task
   * is named, so the command is for the task the session resolves.
   */
  issue?: number;
  /**
   * Only `/approve`, `/accept` and `/ran`: what follows the command starts like a task number (a digit
   * or `#`) but is not one (`11a`, `#0`, `#x`). Such a command is for no task: it is never taken for
   * the task the session resolves, so nothing records it.
   */
  unreadableIssue?: true;
}

/** What follows `/approve` in a type-change approval: `type`, then the type id. */
const TYPE_CHANGE = /^\s+type(?=\s|$)\s*(\S*)/i;

/**
 * What follows `/approve`, `/accept` or `/ran` when it names a task: a number, with or without `#`,
 * then any sentence punctuation stuck to it (`11.`, `#11,`, `7!`), then whitespace or the end.
 * Punctuation inside the word (`11.5`) or letters (`11a`) leave it unreadable.
 */
const ISSUE_NUMBER = /^\s+#?(\d+)[.,;:!?)]*(?=\s|$)/;

/** What follows `/approve`, `/accept` or `/ran` when it starts like a task number: a digit or `#`. */
const LOOKS_LIKE_ISSUE = /^\s+[#\d]/;

/** `/<action>` at the start of a line, then the end of the line or whitespace. */
const COMMAND = /^\/(approve|accept|ran|merge|cancel)(?=\s|$)(.*)$/i;

/**
 * Reads an owner command from a comment body: `/approve`, `/accept`, `/ran`, `/merge` or
 * `/cancel <reason>`. Only the first non-empty line counts, trimmed, and the command must start it
 * (a quoted `> /approve`, `/approved` or a command further down is not a command). The action is
 * matched case-insensitively. `/cancel` needs a reason on the same line, else it is not a command.
 * `/approve type <id>` is a type-change approval and carries `typeId`. `/approve 11`, `/accept #7`
 * and `/ran 11 thanks` carry the `issue` they name (punctuation stuck to the number, as in
 * `/approve 11.`, and words after it are ignored). When the rest starts with a digit or `#` but is no
 * such number (`11a`, `11.5`, `#0`, `0`, `#x`), the command carries `unreadableIssue` instead: it
 * names a task that cannot be read, and is for no task.
 */
export function parseOwnerCommand(body: string): OwnerCommand | null {
  const firstLine = body
    .split(/\r\n?|\n/)
    .map(line => line.trim())
    .find(line => line !== '');
  const match = firstLine === undefined ? null : COMMAND.exec(firstLine);
  if (!match) return null;

  const action = match[1].toLowerCase() as OwnerAction;
  if (action === 'cancel') {
    const reason = match[2].trim();
    return reason ? { action, reason } : null;
  }
  if (action === 'approve') {
    const typeChange = TYPE_CHANGE.exec(match[2]);
    if (typeChange) return { action, typeId: typeChange[1].toLowerCase() };
  }
  if (action === 'merge' || !LOOKS_LIKE_ISSUE.test(match[2])) return { action };
  const issue = namedIssue(match[2]);
  return issue === undefined ? { action, unreadableIssue: true } : { action, issue };
}

/** The task number the rest of a command line starts with, `undefined` when it is no positive whole number. */
function namedIssue(rest: string): number | undefined {
  const digits = ISSUE_NUMBER.exec(rest)?.[1];
  const issue = digits === undefined ? NaN : Number(digits);
  return Number.isSafeInteger(issue) && issue > 0 ? issue : undefined;
}

/**
 * Whether `command` may count for task `issue`: it names that task, or names none. A command that
 * names another task, or a number that cannot be read, never counts for the task it sits on.
 */
export function commandFitsIssue(command: Pick<OwnerCommand, 'issue' | 'unreadableIssue'>, issue: number): boolean {
  return command.unreadableIssue !== true && (command.issue === undefined || command.issue === issue);
}
