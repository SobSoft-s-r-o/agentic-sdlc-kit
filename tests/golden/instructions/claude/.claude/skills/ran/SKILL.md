---
name: ran
description: "Owner command: confirm that you ran the script of a production-data task yourself. Name the task with /ran 11."
disable-model-invocation: true
argument-hint: "[issue]"
---
/ran $ARGUMENTS

The owner confirms they ran the script of a production-data task. `/ran 11` names task 11; without a number the task of this session is meant.

The sdlc prompt hook has already recorded this owner decision, or said in its context line why not. Report that line to the owner. Do not record the decision again yourself. If no line starting "sdlc:" came with this prompt, the hook did not run: tell the owner, check that the session's folder still exists, and offer the comment route.
