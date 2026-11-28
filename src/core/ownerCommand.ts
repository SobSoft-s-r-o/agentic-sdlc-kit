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
   * `/accept #7` (a positive whole number, nothing else on the line after it). Absent when no task
   * is named, so the command is for the task the session resolves.
   */
  issue?: number;
}

/** What follows `/approve` in a type-change approval: `type`, then the type id. */
const TYPE_CHANGE = /^\s+type(?=\s|$)\s*(\S*)/i;

/** What follows `/approve`, `/accept` or `/ran` when it names a task: a number, with or without `#`. */
const ISSUE_NUMBER = /^\s+#?(\d+)\s*$/;

/** `/<action>` at the start of a line, then the end of the line or whitespace. */
const COMMAND = /^\/(approve|accept|ran|merge|cancel)(?=\s|$)(.*)$/i;

/**
 * Reads an owner command from a comment body: `/approve`, `/accept`, `/ran`, `/merge` or
 * `/cancel <reason>`. Only the first non-empty line counts, trimmed, and the command must start it
 * (a quoted `> /approve`, `/approved` or a command further down is not a command). The action is
 * matched case-insensitively. `/cancel` needs a reason on the same line, else it is not a command.
 * `/approve type <id>` is a type-change approval and carries `typeId`. `/approve 11`, `/accept #7`
 * and `/ran 11` carry the `issue` they name; with anything else after the number, or a number that
 * is not a positive whole one, the command names no task (it still is the command).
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
  const issue = action === 'merge' ? undefined : namedIssue(match[2]);
  return issue === undefined ? { action } : { action, issue };
}

/** The task number the rest of a command line names, `undefined` when it names none. */
function namedIssue(rest: string): number | undefined {
  const digits = ISSUE_NUMBER.exec(rest)?.[1];
  const issue = digits === undefined ? NaN : Number(digits);
  return Number.isSafeInteger(issue) && issue > 0 ? issue : undefined;
}
