---
name: cancel
description: "Owner command: cancel the task of this session. Write the reason on the same line, after /cancel."
disable-model-invocation: true
argument-hint: "<reason>"
---
/cancel $ARGUMENTS

The owner cancels the task of this session. The rest of the line is the reason, as in `/cancel superseded by the new design`.

The sdlc prompt hook has already recorded this owner decision, or said in its context line why not. Report that line to the owner. Do not record the decision again yourself. If no line starting "sdlc:" came with this prompt, the hook did not run: tell the owner, check that the session's folder still exists, and offer the comment route.
