import { stringify } from 'yaml';
import { cancelReasonOf, displayPhase } from './projection.js';
import type { Phase, ReadyRecord, TaskState } from './types.js';

/** The heading of the section that shows the checked Ready record in a plan comment; a plan must not write it itself. */
export const CHECKED_READY_HEADING = '#### Checked Ready block';

/**
 * The section that shows the stored Ready record, rendered by the kit: the owner sees exactly what was
 * checked and stored, whatever the author's markdown shows or hides. The fence is longer than any run
 * of backticks in the YAML, and long values are not folded, so the block reads as it was stored.
 * A record with a group adds its two lines, `group: #7` and `inert: yes` or `no`, after the fence.
 */
function checkedReadySection(ready: ReadyRecord): string {
  const yaml = stringify(ready, { lineWidth: 0 }).trimEnd();
  const longestRun = Math.max(0, ...(yaml.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  // The group is told in plain lines under the YAML, where GitHub links `#7` to the group issue.
  const group = [
    ...(ready.group === undefined ? [] : [`group: #${ready.group}`]),
    ...(ready.inert === undefined ? [] : [`inert: ${ready.inert ? 'yes' : 'no'}`]),
  ];
  return `${CHECKED_READY_HEADING}\n\n${fence}yaml\n${yaml}\n${fence}${group.length > 0 ? `\n\n${group.join('\n')}` : ''}`;
}

/**
 * A stage comment: heading, the checked Ready record of a plan when there is one, the stage's markdown,
 * and an approval prompt when the owner must sign off. The same input always gives the same body, so a
 * re-run can find the comment it posted before.
 */
export function renderStageSummary(input: {
  phase: Phase;
  revision: number;
  markdown: string;
  needsApproval: boolean;
  ready?: ReadyRecord;
}): string {
  const heading = `### ${displayPhase(input.phase)} — revision ${input.revision}`;
  // The kit's section comes first, so nothing in the author's markdown can hide it.
  const ready = input.ready === undefined ? '' : `${checkedReadySection(input.ready)}\n\n`;
  const body = `${heading}\n\n${ready}${input.markdown.trim()}`;
  return input.needsApproval ? `${body}\n\n---\n\nApprove with /approve` : body;
}

/** The first line of every delivery report; reconcile looks for it to avoid posting a report twice. */
export const DELIVERY_REPORT_HEADING = '### Delivered';

/** The comment posted when a task completes: what was delivered and the deployments that delivered it. */
export function renderDeliveryReport(state: TaskState): string {
  const lines = [DELIVERY_REPORT_HEADING, ''];
  lines.push(state.targets.length > 0 ? `**Targets:** ${state.targets.join(', ')}` : 'No deployment targets.');
  const urls = state.deliveredBy ?? [];
  if (urls.length > 0) {
    lines.push('', '**Deployments:**', ...urls.map(url => `- ${url}`));
  }
  return lines.join('\n');
}

/** The first line of every cancel report; reconcile looks for it to avoid posting a report twice. */
export const CANCEL_REPORT_HEADING = '### Cancelled';

/** The comment posted when a task is cancelled: why, and which owner action approved it. */
export function renderCancelReport(state: TaskState): string {
  const lines = [CANCEL_REPORT_HEADING, '', `**Reason:** ${cancelReasonOf(state)}`];
  const approval = state.outcomeApproval;
  if (approval) {
    lines.push('', `Approved by ${approval.by} (${approval.ref})`);
  }
  return lines.join('\n');
}
