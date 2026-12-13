---
name: accept
description: "Owner command: accept the published result of a task that ends on your acceptance. Name the task with /accept 11."
disable-model-invocation: true
argument-hint: "[issue]"
---
/accept $ARGUMENTS

The owner accepts the published result of a task that ends on acceptance. `/accept 11` names task 11; without a number the task of this session is meant.

The sdlc prompt hook has already recorded this owner decision, or said in its context line why not. Report that line to the owner. Do not record the decision again yourself. If no line starting "sdlc:" came with this prompt, the hook did not run: tell the owner, check that the session's folder still exists, and offer the comment route.
